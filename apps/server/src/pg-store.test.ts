import { EventBus } from "@crosswise/core";
import { ScriptedToolProvider } from "@crosswise/core/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PgTaskStore } from "./pg-store.js";
import { TaskService, type TaskView } from "./tasks.js";

// These run against a real Postgres. CI starts one; locally, point this at a scratch database.
const url = process.env.CROSSWISE_TEST_DATABASE_URL;
if (process.env.CI && !url) throw new Error("CI must set CROSSWISE_TEST_DATABASE_URL");
// The tests drop and empty the table, so only a database named for tests will do.
if (url && !/test/i.test(new URL(url).pathname)) {
  throw new Error("CROSSWISE_TEST_DATABASE_URL must name a test database, such as crosswise_test");
}

const task = (id: string, patch: Partial<TaskView> = {}): TaskView => ({
  id,
  ask: `ask ${id}`,
  status: "done",
  doer: "anthropic",
  reviewer: "openai",
  result: "answer",
  verdicts: [{ verdict: "pass", issues: [], confidence: 0.9 }],
  usage: { inputTokens: 3, outputTokens: 2 },
  createdAt: 1,
  updatedAt: 1,
  ...patch,
});

describe.skipIf(!url)("PgTaskStore", () => {
  const admin = new pg.Pool({ connectionString: url, max: 1 });
  let store: PgTaskStore;

  beforeAll(async () => {
    await admin.query("DROP TABLE IF EXISTS crosswise_tasks, crosswise_notes");
    // Two servers starting at once must both come up.
    const [a, b] = await Promise.all([PgTaskStore.open(url ?? ""), PgTaskStore.open(url ?? "")]);
    await b.close();
    store = a;
  });
  beforeEach(async () => {
    await admin.query("TRUNCATE crosswise_tasks");
  });
  afterAll(async () => {
    await store?.close();
    await admin.end();
  });

  it("saves and loads tasks whole, newest first, up to the limit", async () => {
    const tasks = [
      task("a", { createdAt: 1 }),
      task("b", { createdAt: 3 }),
      task("c", { createdAt: 2 }),
    ];
    for (const t of tasks) await store.save(t);
    expect((await store.load(10)).map((t) => t.id)).toEqual(["b", "c", "a"]);
    expect(await store.load(2)).toEqual([tasks[1], tasks[2]]);
  });

  it("keeps the newest copy when an older one arrives late", async () => {
    await store.save(task("a", { status: "done", updatedAt: 5 }));
    await store.save(task("a", { status: "working", updatedAt: 4 }));
    expect((await store.load(1))[0]?.status).toBe("done");
    await store.save(task("a", { status: "failed", updatedAt: 6 }));
    expect((await store.load(1))[0]?.status).toBe("failed");
  });

  it("deletes the tasks it is given and nothing else", async () => {
    for (const id of ["a", "b", "c"]) await store.save(task(id));
    await store.delete(["a", "c"]);
    await store.delete([]);
    expect((await store.load(10)).map((t) => t.id)).toEqual(["b"]);
  });

  it("stores text Postgres can't hold by swapping the bad characters", async () => {
    const text = "nul\u0000 half\ud800 pair\ud83d\ude00 हिन्दी";
    await store.save(task("odd", { result: text, ask: "\udfff" }));
    const [back] = await store.load(1);
    expect(back?.result).toBe("nul\ufffd half\ufffd pair\ud83d\ude00 हिन्दी");
    expect(back?.ask).toBe("\ufffd");
  });

  it("prunes all but the newest tasks", async () => {
    for (const [i, id] of ["a", "b", "c", "d"].entries()) {
      await store.save(task(id, { createdAt: i }));
    }
    await store.prune(2);
    expect((await store.load(10)).map((t) => t.id)).toEqual(["d", "c"]);
  });

  it("skips a row that isn't a task instead of showing it", async () => {
    await store.save(task("good"));
    await admin.query(
      "INSERT INTO crosswise_tasks (id, created_at, updated_at, status, body) VALUES ('bad', 9, 9, 'done', $1)",
      [JSON.stringify({ id: "bad", status: "done" })],
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await store.load(10)).map((t) => t.id)).toEqual(["good"]);
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  it("keeps a task through a server restart", async () => {
    const pass = JSON.stringify({ verdict: "pass", issues: [], confidence: 0.9 });
    const make = () =>
      new TaskService({
        bus: new EventBus(),
        providers: {
          anthropic: new ScriptedToolProvider("anthropic", [{ text: "Answer" }]),
          openai: new ScriptedToolProvider("openai", [], [pass]),
        },
        store,
      });
    const before = make();
    const { id } = before.create("What changed?");
    await before.idle();
    await before.flush();

    const after = make();
    expect(await after.restore()).toBe(1);
    expect(after.get(id)).toEqual(before.get(id));
    expect(after.get(id)?.status).toBe("done");
  });

  it("prunes on restore before new tasks are created, so it never deletes them", async () => {
    for (const [i, id] of ["a", "b", "c", "d", "e"].entries()) {
      await store.save(task(id, { createdAt: i + 1, updatedAt: i + 1 }));
    }
    const pass = JSON.stringify({ verdict: "pass", issues: [], confidence: 0.9 });
    const service = new TaskService({
      bus: new EventBus(),
      providers: {
        anthropic: new ScriptedToolProvider("anthropic", [{ text: "A" }, { text: "B" }]),
        openai: new ScriptedToolProvider("openai", [], [pass, pass]),
      },
      store,
      maxTasks: 3,
      now: () => 100,
    });
    expect(await service.restore()).toBe(3);
    service.create("new one");
    service.create("new two");
    await service.idle();
    await service.flush();
    // The database holds exactly what the server shows: the two new tasks and the newest old one.
    const kept = (await store.load(10)).map((t) => t.ask).sort();
    expect(kept).toEqual(
      service
        .list()
        .map((t) => t.ask)
        .sort(),
    );
    expect(kept).toEqual(["ask e", "new one", "new two"]);
  });

  it("keeps the person's notes, newest wins", async () => {
    await admin.query("DELETE FROM crosswise_notes");
    expect(await store.loadNotes()).toBeUndefined();
    await store.saveNotes("No meetings before 10.\u0000", 5);
    await expect(store.saveNotes("older", 4)).rejects.toThrow("newer notes");
    expect(await store.loadNotes()).toEqual({ text: "No meetings before 10.\ufffd", updatedAt: 5 });
    await store.saveNotes("newer", 6);
    expect((await store.loadNotes())?.text).toBe("newer");
  });

  it("refuses to open when it can't reach the database", async () => {
    const bad = new URL(url ?? "");
    bad.port = "1";
    await expect(PgTaskStore.open(bad.toString())).rejects.toThrow();
  });
});
