import { type ChildProcess, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";

export interface ProcessInfo {
  id: string;
  command: string;
  /** The project folder it runs in, with symlinks resolved. */
  cwd: string;
  /** The task whose agent started it, if any. */
  taskId?: string;
  status: "running" | "exited";
  /** Null while running, or when a signal ended it. */
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  endedAt?: number;
  /** Ports of the local web addresses it printed while running, as a dev server does. */
  ports: number[];
}

export type ProcessEvent =
  | { type: "process.started"; process: ProcessInfo }
  | { type: "process.ports"; process: ProcessInfo }
  | { type: "process.output"; id: string; data: string }
  | { type: "process.exited"; process: ProcessInfo };

export interface ProcessManagerOptions {
  /** Folders commands may run in; each must exist. The first is the default. More can be added. */
  projects: readonly string[];
  /** Most processes running at once. */
  maxRunning?: number;
  /** Output kept per process; older output is dropped first. */
  maxBufferChars?: number;
  /** Finished processes kept for their output. */
  keepFinished?: number;
  /** The environment commands start from; secrets are removed from it. */
  env?: NodeJS.ProcessEnv;
  onEvent?: (event: ProcessEvent) => void;
  now?: () => number;
  /** How long a process gets to exit after SIGTERM before SIGKILL. */
  killGraceMs?: number;
}

/** Names of settings that usually hold secrets. */
const SECRET_NAME =
  /(?:PASSWORD|PASSWD)$|ACCESS_KEY|KEY_ID$|(?:^|_)(?:API_?KEY|KEY|SECRET|TOKEN|PASS|PWD|PAT|DSN|AUTH|CREDENTIALS?|URL)$|^(?:CROSSWISE_|SSH_AUTH_SOCK$|NPM_CONFIG_)/i;

/** How often an exited command's group is checked for leftovers that keep its output open. */
const DRAIN_MS = 500;
const MAX_POLL_MS = 5000;

/**
 * The environment with settings that look like secrets taken out, so a command doesn't pick
 * them up by accident. It runs as the person, though, so it can still find them elsewhere.
 */
export function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_NAME.test(name)));
}

/**
 * True while any live process is in the group led by `pid`. On Linux, zombies, which some
 * containers never reap, don't count.
 */
function groupAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  return process.platform !== "linux" || liveMembers(pid);
}

function liveMembers(group: number): boolean {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return true;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    try {
      // Fields after the name in parentheses: state, parent, group.
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(pgrp) === group && state !== "Z") return true;
    } catch {
      // The process ended while we looked.
    }
  }
  return false;
}

/** Moves `index` past a low surrogate, so a cut never splits a character in two. */
function startOfChar(text: string, index: number): number {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index + 1 : index;
}

/** The last `maxChars` of `text`, never starting halfway through a character. */
export function keepTail(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(startOfChar(text, text.length - maxChars));
}

// Colour and cursor codes mean nothing to a model, and split a printed address.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escape codes
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
export const stripAnsi = (text: string) => text.replace(ANSI, "");

const copy = (info: ProcessInfo): ProcessInfo => ({ ...info, ports: [...info.ports] });

/** A local web address, as dev servers print it: `http://localhost:5173/`. */
const LOCAL_URL =
  /\bhttp:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})(?=[/\s"'),;\]]|\.?$)/gm;
/** The longest unfinished line kept for finding an address in it once it ends. */
const SCAN_TAIL = 1024;
const MAX_PORTS = 5;

interface Running {
  info: ProcessInfo;
  /** The line printed so far but not ended, for finding an address in it once it ends. */
  scanTail: string;
  child: ChildProcess;
  chunks: string[];
  chars: number;
  /** Characters dropped from the front because the buffer was full. */
  dropped: number;
  /** Marks it exited at once, for a group that SIGKILL couldn't clear. */
  forceFinish: () => void;
  exited: Promise<void>;
}

/**
 * Runs shell commands in the person's project folders. Each command gets its own process
 * group, so stopping it also stops whatever it started, like a dev server's workers.
 */
export class ProcessManager {
  readonly #projects: string[];
  readonly #processes = new Map<string, Running>();
  readonly #listeners = new Set<(event: ProcessEvent) => void>();
  readonly #options: Required<Omit<ProcessManagerOptions, "projects" | "onEvent">> &
    Pick<ProcessManagerOptions, "onEvent">;
  #nextId = 1;

  private constructor(projects: string[], options: ProcessManagerOptions) {
    this.#projects = projects;
    this.#options = {
      maxRunning: 8,
      maxBufferChars: 512_000,
      keepFinished: 50,
      env: process.env,
      now: Date.now,
      killGraceMs: 3000,
      ...options,
    };
  }

  /** Resolves the project folders first, so later checks compare real paths. */
  static async create(options: ProcessManagerOptions): Promise<ProcessManager> {
    const manager = new ProcessManager([], options);
    for (const folder of options.projects) await manager.addProject(folder);
    return manager;
  }

  /** Adds a project folder and returns its real path. Folders can't overlap. */
  async addProject(folder: string): Promise<string> {
    if (!isAbsolute(folder)) throw new Error(`Project folders must be absolute: ${folder}`);
    const real = await realpath(folder);
    if (!(await stat(real)).isDirectory()) throw new Error(`Not a folder: ${folder}`);
    const overlap = this.#projects.find(
      (root) => root === real || real.startsWith(root + sep) || root.startsWith(real + sep),
    );
    if (overlap === real) throw new Error(`${real} is already a project`);
    if (overlap) throw new Error(`${real} overlaps the project ${overlap}`);
    this.#projects.push(real);
    return real;
  }

  /** Removes a project folder, once nothing runs in it. */
  removeProject(folder: string): void {
    const at = this.#projects.indexOf(folder);
    if (at === -1) throw new Error(`${folder} isn't a project`);
    const inside = (cwd: string) => cwd === folder || cwd.startsWith(folder + sep);
    const running = this.list().filter((p) => p.status === "running" && inside(p.cwd));
    if (running.length > 0) {
      throw new Error(`Stop the ${running.length} running command(s) in it first`);
    }
    this.#projects.splice(at, 1);
  }

  /** Calls `listener` with every start, output and exit until the returned function is called. */
  subscribe(listener: (event: ProcessEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get projects(): readonly string[] {
    return this.#projects;
  }

  /**
   * The real folder for `cwd`, which may be relative to the first project. Throws unless it is
   * one of the project folders or inside one, also after following symlinks.
   */
  async resolveCwd(cwd?: string): Promise<string> {
    const base = this.#projects[0];
    if (!base) throw new Error("There are no project folders yet: add one in Crosswise first");
    let real: string;
    try {
      real = await realpath(resolve(base, cwd ?? "."));
    } catch {
      throw new Error(`No such folder: ${cwd}`);
    }
    if (!this.#projects.some((root) => real === root || real.startsWith(root + sep))) {
      throw new Error(`${cwd} is outside the project folders: ${this.#projects.join(", ")}`);
    }
    if (!(await stat(real)).isDirectory()) throw new Error(`Not a folder: ${cwd}`);
    return real;
  }

  /** Starts `command` with /bin/sh in `cwd`, a folder that resolveCwd returned. */
  start(command: string, cwd: string, taskId?: string): ProcessInfo {
    const running = [...this.#processes.values()].filter((p) => p.info.status === "running");
    if (running.length >= this.#options.maxRunning) {
      throw new Error(`${this.#options.maxRunning} processes are already running; stop one first`);
    }
    const child = spawn("/bin/sh", ["-c", command], {
      cwd,
      env: scrubEnv(this.#options.env),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const info: ProcessInfo = {
      id: `p${this.#nextId++}`,
      command,
      cwd,
      ...(taskId ? { taskId } : {}),
      status: "running",
      exitCode: null,
      signal: null,
      startedAt: this.#options.now(),
      ports: [],
    };
    let done!: () => void;
    const entry: Running = {
      info,
      scanTail: "",
      child,
      chunks: [],
      chars: 0,
      dropped: 0,
      forceFinish: () => {},
      exited: new Promise((resolve) => (done = resolve)),
    };
    this.#processes.set(info.id, entry);
    const flushes: Array<() => void> = [];
    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder("utf8");
      const flush = () => this.#append(entry, decoder.end());
      flushes.push(flush);
      stream?.on("data", (chunk: Buffer) => this.#append(entry, decoder.write(chunk)));
      stream?.on("end", flush);
    }
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (info.status === "exited") return;
      Object.assign(info, {
        status: "exited",
        exitCode: code,
        signal,
        endedAt: this.#options.now(),
        // Nothing serves on them any more.
        ports: [],
      });
      // Pruned first, so anyone listing processes on this event sees only those still kept.
      this.#prune();
      this.#emit({ type: "process.exited", process: copy(info) });
      done();
    };
    // A process counts as running while anything in its group is, so a server it put in the
    // background can still be stopped with it. Once the command has exited, the group is
    // checked until it is gone; then the streams are closed, since a child that left the group
    // could hold them open for ever. "close" alone isn't enough: output sent to a file closes
    // the streams while the group still runs.
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let closed = false;
    let poll: NodeJS.Timeout | undefined;
    let drain: NodeJS.Timeout | undefined;
    const settle = () => {
      if (!exit || info.status === "exited") return;
      if (groupAlive(child.pid)) {
        // Checked less often the longer it runs, since a server can run for hours.
        if (!poll) {
          let wait = DRAIN_MS;
          const next = () => {
            poll = setTimeout(() => {
              settle();
              if (info.status === "running") {
                wait = Math.min(wait * 2, MAX_POLL_MS);
                next();
              }
            }, wait);
            poll.unref();
          };
          next();
        }
        return;
      }
      clearTimeout(poll);
      if (closed) {
        clearTimeout(drain);
        finish(exit.code, exit.signal);
        return;
      }
      // The group is gone but the streams are open: give them a moment to deliver the rest.
      drain ??= setTimeout(() => {
        for (const flush of flushes) flush();
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (exit) finish(exit.code, exit.signal);
      }, DRAIN_MS);
      drain.unref();
    };
    entry.forceFinish = () => {
      clearTimeout(poll);
      clearTimeout(drain);
      for (const flush of flushes) flush();
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(exit?.code ?? null, exit?.signal ?? "SIGKILL");
    };
    child.on("exit", (code, signal) => {
      exit = { code, signal };
      settle();
    });
    child.on("close", () => {
      closed = true;
      settle();
    });
    child.on("error", (error) => {
      this.#append(entry, `${error.message}\n`);
      finish(null, null);
    });
    this.#emit({ type: "process.started", process: copy(info) });
    return copy(info);
  }

  get(id: string): ProcessInfo | undefined {
    const entry = this.#processes.get(id);
    return entry && copy(entry.info);
  }

  list(): ProcessInfo[] {
    return [...this.#processes.values()].map((p) => copy(p.info));
  }

  /**
   * The newest `maxChars` of output, whether older output was left out, and `end`: how many
   * characters the process has printed in all, so `end - text.length` is where `text` starts.
   */
  output(
    id: string,
    maxChars = Number.POSITIVE_INFINITY,
  ): { text: string; truncated: boolean; end: number } {
    const entry = this.#processes.get(id);
    if (!entry) throw new Error(`No process ${id}`);
    const text = entry.chunks.join("");
    const cut = startOfChar(text, Math.max(0, text.length - maxChars));
    return {
      text: text.slice(cut),
      truncated: cut > 0 || entry.dropped > 0,
      end: entry.dropped + entry.chars,
    };
  }

  /** Resolves when the process has exited, or with it still running once `timeoutMs` passes. */
  async wait(id: string, timeoutMs: number, signal?: AbortSignal): Promise<ProcessInfo> {
    const entry = this.#processes.get(id);
    if (!entry) throw new Error(`No process ${id}`);
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        entry.exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
        new Promise<void>((_, reject) => {
          if (!signal) return;
          onAbort = () => reject(signal.reason);
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
    return copy(entry.info);
  }

  /** Stops the process and everything it started: SIGTERM, then SIGKILL after a grace period. */
  async stop(id: string): Promise<ProcessInfo> {
    const entry = this.#processes.get(id);
    if (!entry) throw new Error(`No process ${id}`);
    if (entry.info.status === "running") {
      const grace = this.#options.killGraceMs;
      this.#signal(entry, "SIGTERM");
      const kill = setTimeout(() => this.#signal(entry, "SIGKILL"), grace);
      // What's left after SIGKILL can't run any more, such as a zombie nobody reaps.
      const give = setTimeout(() => entry.forceFinish(), grace * 2 + DRAIN_MS);
      await entry.exited;
      clearTimeout(kill);
      clearTimeout(give);
    }
    return copy(entry.info);
  }

  /** Stops every running process, for shutdown. */
  async stopAll(): Promise<void> {
    await Promise.all(
      [...this.#processes.values()]
        .filter((p) => p.info.status === "running")
        .map((p) => this.stop(p.info.id)),
    );
  }

  #signal(entry: Running, signal: NodeJS.Signals): void {
    const pid = entry.child.pid;
    if (pid === undefined) return;
    try {
      // A negative pid signals the whole group.
      process.kill(-pid, signal);
    } catch {
      // The group is already gone.
    }
  }

  #append(entry: Running, data: string): void {
    if (!data) return;
    this.#findPorts(entry, data);
    entry.chunks.push(data);
    entry.chars += data.length;
    const max = this.#options.maxBufferChars;
    while (entry.chars > max && entry.chunks.length > 0) {
      const first = entry.chunks[0] as string;
      const over = entry.chars - max;
      if (first.length <= over) {
        entry.chunks.shift();
        entry.chars -= first.length;
        entry.dropped += first.length;
      } else {
        const cut = startOfChar(first, over);
        entry.chunks[0] = first.slice(cut);
        entry.chars -= cut;
        entry.dropped += cut;
      }
    }
    this.#emit({ type: "process.output", id: entry.info.id, data });
  }

  /** Looks in each finished line for a local address, so one cut across two chunks counts once. */
  #findPorts(entry: Running, data: string): void {
    const { info } = entry;
    const text = entry.scanTail + data;
    // A line ends at a newline, or at a carriage return, as a progress line redrawn in place.
    const end = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
    entry.scanTail = text.slice(end).slice(-SCAN_TAIL);
    if (end === 0 || info.status !== "running" || info.ports.length >= MAX_PORTS) return;
    let found = false;
    for (const [, digits] of stripAnsi(text.slice(0, end)).matchAll(LOCAL_URL)) {
      const port = Number(digits);
      if (port < 1 || port > 65535 || info.ports.includes(port)) continue;
      info.ports.push(port);
      found = true;
      if (info.ports.length >= MAX_PORTS) break;
    }
    if (found) this.#emit({ type: "process.ports", process: copy(info) });
  }

  #prune(): void {
    const finished = [...this.#processes.values()].filter((p) => p.info.status === "exited");
    for (const old of finished.slice(
      0,
      Math.max(0, finished.length - this.#options.keepFinished),
    )) {
      this.#processes.delete(old.info.id);
    }
  }

  #emit(event: ProcessEvent): void {
    for (const listener of [this.#options.onEvent, ...this.#listeners]) {
      try {
        listener?.(event);
      } catch (error) {
        console.error("[crosswise] process listener failed:", error);
      }
    }
  }
}
