import pg from "pg";
import type { NotesStore } from "./notes.js";
import type { TaskStatus, TaskStore, TaskView } from "./tasks.js";

const STATUSES: ReadonlySet<string> = new Set<TaskStatus>([
  "working",
  "needs_you",
  "done",
  "disputed",
  "failed",
  "cancelled",
]);

/**
 * Postgres can't store NUL or half of a surrogate pair in jsonb, and one such character would
 * make every save of the task fail. Both become U+FFFD, the usual stand-in.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching NUL is the point.
const UNSTORABLE = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const storable = (_key: string, value: unknown) =>
  typeof value === "string" ? value.replace(UNSTORABLE, "\ufffd") : value;

/**
 * Any number, so a new server starting while the old one is still stopping takes its turn
 * creating the table. One server per database: each treats every stored task as its own.
 */
const MIGRATION_LOCK = 0x63_72_6f_73;

const MIGRATION = `
CREATE TABLE IF NOT EXISTS crosswise_tasks (
  id text PRIMARY KEY,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  status text NOT NULL,
  body jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS crosswise_tasks_created_at ON crosswise_tasks (created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS crosswise_notes (
  id smallint PRIMARY KEY CHECK (id = 1),
  text text NOT NULL,
  updated_at bigint NOT NULL
);
`;

/** Keeps tasks in Postgres, one row each, with the whole task as JSON. */
export class PgTaskStore implements TaskStore, NotesStore {
  readonly #pool: pg.Pool;

  private constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  /** Connects, creates the table if needed, and returns the store. */
  static async open(connectionString: string): Promise<PgTaskStore> {
    // A database that hangs must not hold a task's saves, or shutdown, forever.
    const pool = new pg.Pool({
      connectionString,
      max: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
    });
    // An idle connection dropping must not crash the server; the next query reconnects.
    pool.on("error", (error) => console.error("[crosswise] database connection lost:", error));
    try {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
        await client.query(MIGRATION);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      await pool.end().catch(() => {});
      throw error;
    }
    return new PgTaskStore(pool);
  }

  async load(limit: number): Promise<TaskView[]> {
    const { rows } = await this.#pool.query<{ body: unknown }>(
      "SELECT body FROM crosswise_tasks ORDER BY created_at DESC, id DESC LIMIT $1",
      [limit],
    );
    const tasks: TaskView[] = [];
    for (const { body } of rows) {
      if (isTaskView(body)) tasks.push(body);
      else console.error("[crosswise] skipped a stored task that doesn't look like one");
    }
    return tasks;
  }

  async save(task: TaskView): Promise<void> {
    // The guard keeps an older copy from overwriting a newer one.
    await this.#pool.query(
      `INSERT INTO crosswise_tasks (id, created_at, updated_at, status, body)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE
         SET updated_at = excluded.updated_at, status = excluded.status, body = excluded.body
         WHERE crosswise_tasks.updated_at <= excluded.updated_at`,
      [task.id, task.createdAt, task.updatedAt, task.status, JSON.stringify(task, storable)],
    );
  }

  async prune(keep: number): Promise<void> {
    await this.#pool.query(
      `DELETE FROM crosswise_tasks WHERE id NOT IN (
         SELECT id FROM crosswise_tasks ORDER BY created_at DESC, id DESC LIMIT $1
       )`,
      [keep],
    );
  }

  async delete(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.#pool.query("DELETE FROM crosswise_tasks WHERE id = ANY($1::text[])", [ids]);
  }

  async loadNotes(): Promise<{ text: string; updatedAt: number } | undefined> {
    const { rows } = await this.#pool.query<{ text: string; updated_at: string }>(
      "SELECT text, updated_at FROM crosswise_notes WHERE id = 1",
    );
    const row = rows[0];
    return row ? { text: row.text, updatedAt: Number(row.updated_at) } : undefined;
  }

  async saveNotes(text: string, updatedAt: number): Promise<void> {
    const { rowCount } = await this.#pool.query(
      `INSERT INTO crosswise_notes (id, text, updated_at) VALUES (1, $1, $2)
       ON CONFLICT (id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at
         WHERE crosswise_notes.updated_at <= excluded.updated_at`,
      [text.replace(UNSTORABLE, "\ufffd"), updatedAt],
    );
    if (rowCount === 0) throw new Error("The database has newer notes than these");
  }

  /** Closes the pool, giving up after `ms` if a connection is stuck. */
  async close(ms = 2_000): Promise<void> {
    await Promise.race([
      this.#pool.end(),
      new Promise<void>((resolve) => setTimeout(resolve, ms).unref()),
    ]);
  }
}

/** A light check that a stored row is a task, so a bad row is skipped rather than shown. */
function isTaskView(value: unknown): value is TaskView {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const usage = v.usage as Record<string, unknown> | null | undefined;
  return (
    typeof v.id === "string" &&
    typeof v.ask === "string" &&
    typeof v.status === "string" &&
    STATUSES.has(v.status) &&
    (v.doer === "anthropic" || v.doer === "openai") &&
    (v.reviewer === "anthropic" || v.reviewer === "openai") &&
    Array.isArray(v.verdicts) &&
    v.verdicts.every((x) => typeof x === "object" && x !== null && typeof x.verdict === "string") &&
    (v.result === undefined || typeof v.result === "string") &&
    (v.original === undefined || typeof v.original === "string") &&
    (v.error === undefined || typeof v.error === "string") &&
    (v.origin === undefined || v.origin === "brief") &&
    typeof usage === "object" &&
    usage !== null &&
    typeof usage.inputTokens === "number" &&
    typeof usage.outputTokens === "number" &&
    typeof v.createdAt === "number" &&
    typeof v.updatedAt === "number"
  );
}
