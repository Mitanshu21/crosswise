import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** A command the person allowed to run in one folder without asking each time. */
export interface CommandRule {
  id: string;
  /** The tool it was allowed for: a yes to run_command, which has a time limit, isn't one to start_process. */
  tool: string;
  /** The real project folder, as ProcessManager.resolveCwd returns it. */
  cwd: string;
  /** Matched exactly, after trimming. */
  command: string;
  createdAt: number;
}

/** Plain words only: no pipes, redirects, quotes, variables, globs or hidden characters. */
const PLAIN = /^[A-Za-z0-9_\-./:=@,+% ]+$/;

/** A name inside the folder: no flag, no absolute path, no way up. */
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_:.@+-]*$/;
const isName = (word: string | undefined) =>
  word !== undefined && NAME.test(word) && !word.includes("..");

/** Package scripts the project defines, which a person usually runs again and again. */
const PACKAGE_SCRIPTS = new Set([
  "test",
  "t",
  "build",
  "lint",
  "typecheck",
  "check",
  "dev",
  "start",
]);

function packageCommand(args: readonly string[]): boolean {
  let rest = args;
  if (rest[0] === "--filter" || rest[0] === "-F") {
    if (!isName(rest[1])) return false;
    rest = rest.slice(2);
  }
  const [sub, script, ...extra] = rest;
  if (extra.length > 0) return false;
  if (sub === "run") return isName(script);
  return PACKAGE_SCRIPTS.has(sub ?? "") && script === undefined;
}

/** Exactly one of `forms`, word for word. */
const oneOf =
  (...forms: string[]) =>
  (args: readonly string[]) =>
    forms.includes(args.join(" "));

/**
 * The commands that can be allowed for good. Each takes almost no arguments, so a saved rule
 * can't carry a flag that writes elsewhere, loads outside code or reads outside the folder.
 * What they do still depends on the folder's own scripts, which the card says.
 */
const ALLOWED: Record<string, (args: readonly string[]) => boolean> = {
  pwd: oneOf(""),
  ls: (args) => args.every(isName),
  // Only these git commands, with no arguments: diff and show can run programs a repository's
  // settings name.
  git: oneOf("status", "log", "log --oneline"),
  npm: packageCommand,
  pnpm: packageCommand,
  yarn: packageCommand,
  cargo: oneOf("test", "build", "check", "clippy"),
  go: oneOf("test ./...", "build ./...", "vet ./..."),
  make: (args) => args.every(isName),
  tsc: oneOf("--noEmit"),
  vitest: oneOf("", "run"),
  pytest: oneOf(""),
};

/**
 * Why a command must always ask, or undefined when it may be allowed for good. A rule replays
 * the exact command, so only a short list of build and test commands qualifies, written plainly.
 */
export function riskOf(command: string): string | undefined {
  const text = command.trim();
  if (!PLAIN.test(text)) {
    return "it uses shell syntax such as pipes, redirects, quotes or variables";
  }
  const [program = "", ...args] = text.split(/ +/);
  const check = Object.hasOwn(ALLOWED, program) ? ALLOWED[program] : undefined;
  if (!check?.(args)) {
    return "only a few plain build and test commands, with no extra flags, can be allowed for good";
  }
  return undefined;
}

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
    typeof v.createdAt === "number"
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

  /** A rule saved by an older, looser check never lets a command through that now asks. */
  allows(tool: string, cwd: string, command: string): boolean {
    const wanted = command.trim();
    if (riskOf(wanted)) return false;
    return this.#rules.some(
      (rule) => rule.tool === tool && rule.cwd === cwd && rule.command === wanted,
    );
  }

  /** Throws for a risky command, which always asks. Adding one that exists returns it. */
  add(tool: string, cwd: string, command: string): Promise<CommandRule> {
    const wanted = command.trim();
    const risk = riskOf(wanted);
    if (risk) return Promise.reject(new Error(`This command always asks, because ${risk}`));
    if (!wanted) return Promise.reject(new Error("The command is empty"));
    return this.#change((rules) => {
      const existing = rules.find(
        (rule) => rule.tool === tool && rule.cwd === cwd && rule.command === wanted,
      );
      if (existing) return { next: rules, result: { ...existing } };
      const rule: CommandRule = {
        id: this.options.newId?.() ?? crypto.randomUUID(),
        tool,
        cwd,
        command: wanted,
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
