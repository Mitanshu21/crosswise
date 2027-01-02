import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { matchesPattern, neverSaved, patternRisk } from "./commands.js";

/** A command the person allowed to run in one folder without asking each time. */
export interface CommandRule {
  id: string;
  /** The tool it was allowed for: a yes to run_command, which has a time limit, isn't one to start_process. */
  tool: string;
  /** The real project folder, as ProcessManager.resolveCwd returns it, or * for every project. */
  cwd: string;
  /** Matched exactly, after trimming; with `pattern`, a prefix such as `pnpm test *`. */
  command: string;
  /** Set when `command` ends in * and covers any plain words after its fixed ones. */
  pattern?: true;
  createdAt: number;
}

/**
 * Why a command must always ask, or undefined when it may be allowed for good. A rule replays
 * the exact command, one plain command with no shell syntax, so it can't carry another; those
 * that delete, install, use the network, run as another user or reach outside the project never
 * qualify.
 */
export function riskOf(command: string): string | undefined {
  return neverSaved(command);
}

/** A rule's folder when it holds in every project. */
export const EVERY_PROJECT = "*";

export interface RuleStore {
  load(): Promise<CommandRule[]>;
  save(rules: readonly CommandRule[]): Promise<void>;
}

/** Keeps rules in a JSON file only the person can read, written atomically. */
export function fileRuleStore(path: string): RuleStore {
  return {
    async load() {
      try {
        const data: unknown = JSON.parse(await readFile(path, "utf8"));
        if (!Array.isArray(data)) throw new Error(`${path} doesn't hold a list of rules`);
        return data.filter(isRule);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
    async save(rules) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      // A name of its own for each write, so no other writer of this file can write into it.
      const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify(rules, null, 2)}\n`, { mode: 0o600 });
        await rename(temporary, path);
      } catch (error) {
        await unlink(temporary).catch(() => {});
        throw error;
      }
    },
  };
}

function isRule(value: unknown): value is CommandRule {
  const v = value as Partial<CommandRule> | null;
  return (
    typeof v?.id === "string" &&
    typeof v.tool === "string" &&
    typeof v.cwd === "string" &&
    typeof v.command === "string" &&
    typeof v.createdAt === "number" &&
    (v.pattern === undefined || v.pattern === true)
  );
}

/** The person's standing yeses. Only the person adds them, through the API, never a model. */
export class CommandRules {
  #rules: CommandRule[] = [];
  #writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: RuleStore,
    private readonly options: { now?: () => number; newId?: () => string } = {},
  ) {}

  async load(): Promise<void> {
    this.#rules = await this.store.load();
  }

  list(): CommandRule[] {
    return this.#rules.map((rule) => ({ ...rule }));
  }

  /**
   * True when a rule for this tool, in this folder or every project, covers the command. A rule
   * saved by an older, looser check never lets a command through that now asks.
   */
  allows(tool: string, cwd: string, command: string): boolean {
    const wanted = command.trim();
    if (riskOf(wanted)) return false;
    return this.#rules.some(
      (rule) =>
        rule.tool === tool &&
        (rule.cwd === cwd || rule.cwd === EVERY_PROJECT) &&
        (rule.pattern ? matchesPattern(rule.command, wanted) : rule.command === wanted),
    );
  }

  /**
   * Throws for a risky command or pattern, which always asks. `cwd` is a project folder, or * for
   * every project. Adding one that exists returns it.
   */
  add(
    tool: string,
    cwd: string,
    command: string,
    options: { pattern?: boolean } = {},
  ): Promise<CommandRule> {
    const wanted = command.trim();
    const risk = options.pattern ? patternRisk(wanted) : riskOf(wanted);
    if (risk) return Promise.reject(new Error(`This command always asks, because ${risk}`));
    if (!wanted) return Promise.reject(new Error("The command is empty"));
    return this.#change((rules) => {
      const existing = rules.find(
        (rule) =>
          rule.tool === tool &&
          rule.cwd === cwd &&
          rule.command === wanted &&
          Boolean(rule.pattern) === Boolean(options.pattern),
      );
      if (existing) return { next: rules, result: { ...existing } };
      const rule: CommandRule = {
        id: this.options.newId?.() ?? crypto.randomUUID(),
        tool,
        cwd,
        command: wanted,
        ...(options.pattern ? { pattern: true as const } : {}),
        createdAt: this.options.now?.() ?? Date.now(),
      };
      return { next: [...rules, rule], result: { ...rule } };
    });
  }

  /** Returns false when there was no such rule. */
  remove(id: string): Promise<boolean> {
    return this.#change((rules) => {
      const next = rules.filter((rule) => rule.id !== id);
      return next.length === rules.length ? { next: rules, result: false } : { next, result: true };
    });
  }

  /**
   * Changes run one at a time, each on the list the one before left, and the list in memory
   * changes only once the store holds it.
   */
  #change<T>(update: (rules: CommandRule[]) => { next: CommandRule[]; result: T }): Promise<T> {
    const run = this.#writes.then(async () => {
      const { next, result } = update(this.#rules);
      if (next !== this.#rules) {
        await this.store.save(next);
        this.#rules = next;
      }
      return result;
    });
    this.#writes = run.then(
      () => {},
      () => {},
    );
    return run;
  }
}
