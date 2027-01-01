import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CommandRules, ProcessManager } from "@crosswise/shell";
import {
  changedFiles,
  currentBranch,
  GitError,
  git,
  projectGit,
  pushBranch,
  unpushedCommits,
} from "./queue/git.js";
import { QueueError, type QueueService } from "./queue/service.js";
import type { ProjectGit } from "./queue/types.js";

export interface ProjectInfo {
  /** The real path. */
  folder: string;
  name: string;
  /** Set at startup with CROSSWISE_PROJECTS, or added in the app, which can also remove it. */
  source: "startup" | "app";
  addedAt?: number;
  /** An added folder that isn't there now, like an unplugged drive. Its tasks wait for it. */
  missing?: boolean;
}

/** What a project's Changes tab shows. */
export interface ProjectChanges {
  files: Array<{ status: string; path: string }>;
  /** True when there are more files than listed. */
  more: boolean;
  /** Commits origin doesn't have; left out when origin has no such branch. */
  commits?: Array<{ sha: string; subject: string }>;
}

/** Most uncommitted files listed for one project. */
const MAX_FILES = 300;
/** Projects whose git status is read at the same time. */
const GIT_AT_ONCE = 4;

export class ProjectError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Saved {
  folder: string;
  addedAt: number;
}

export interface ProjectsOptions {
  processes: ProcessManager;
  rules: CommandRules;
  queue?: QueueService;
  /** The folders from CROSSWISE_PROJECTS, already real paths. */
  startup: readonly string[];
  /** Where added projects are kept. */
  file: string;
  /** Folders may be added only inside this one, never it. */
  home: string;
  /** False keeps the list to the startup folders. */
  canAdd: boolean;
  /** Folders Crosswise keeps its own things in, which are never projects. */
  reserved?: readonly string[];
  onChange?: (projects: ProjectInfo[]) => void;
  now?: () => number;
}

/** Most projects added in the app. */
const MAX_PROJECTS = 40;
/** Folder names never searched for projects, as they are big and hold none worth adding. */
const SKIP = new Set(["node_modules", "Library", "Applications", "Pictures", "Music", "Movies"]);

/**
 * The person's project folders: the startup ones and those added in the app. An added folder
 * gives coding agents edits and approved commands in it, so only a git project's top folder
 * inside the home folder may be added, and never a hidden one like ~/.ssh.
 */
export class Projects {
  readonly #options: ProjectsOptions;
  #gitRead: Promise<ProjectGit[]> | undefined;
  /** Copied, since the list given may be the live one of commands, which grows as folders are added. */
  readonly #startup: string[];
  #added: Saved[] = [];
  #missing = new Set<string>();
  #home = "";
  #reserved: string[] = [];
  #writes: Promise<unknown> = Promise.resolve();

  private constructor(options: ProjectsOptions) {
    this.#options = options;
    this.#startup = [...options.startup];
  }

  /** Loads the added folders and hands those that are there to commands and the queue. */
  static async open(options: ProjectsOptions): Promise<Projects> {
    const projects = new Projects(options);
    projects.#home = await realpath(options.home);
    projects.#reserved = await Promise.all(
      (options.reserved ?? []).map((folder) => realpath(folder).catch(() => resolve(folder))),
    );
    projects.#added = await readSaved(options.file);
    for (const { folder } of projects.#added) {
      try {
        await projects.#check(folder, { adding: false });
        const real = await options.processes.addProject(folder);
        options.queue?.addProject(real);
      } catch {
        projects.#missing.add(folder);
      }
    }
    return projects;
  }

  get canAdd(): boolean {
    return this.#options.canAdd;
  }

  list(): ProjectInfo[] {
    const startup = this.#startup.map(
      (folder): ProjectInfo => ({ folder, name: basename(folder), source: "startup" }),
    );
    const added = this.#added.map(
      ({ folder, addedAt }): ProjectInfo => ({
        folder,
        name: basename(folder),
        source: "app",
        addedAt,
        ...(this.#missing.has(folder) ? { missing: true } : {}),
      }),
    );
    return [...startup, ...added];
  }

  /**
   * The git status of each project that is here now. A few projects are read at a time, and
   * callers that ask while a read is under way share it, so many open pages cost one read.
   */
  git(): Promise<ProjectGit[]> {
    this.#gitRead ??= (async () => {
      try {
        const folders = this.list()
          .filter((p) => !p.missing)
          .map((p) => p.folder);
        const out: ProjectGit[] = new Array(folders.length);
        let next = 0;
        const worker = async () => {
          for (let i = next++; i < folders.length; i = next++)
            out[i] = await projectGit(folders[i] as string);
        };
        await Promise.all(Array.from({ length: Math.min(GIT_AT_ONCE, folders.length) }, worker));
        return out;
      } finally {
        this.#gitRead = undefined;
      }
    })();
    return this.#gitRead;
  }

  /** The files not committed and the commits not pushed in one project. */
  async changes(folder: string): Promise<ProjectChanges> {
    this.#present(folder);
    try {
      const files = await changedFiles(folder);
      const branch = await currentBranch(folder);
      const commits = branch ? await unpushedCommits(folder, branch) : undefined;
      return {
        files: files.slice(0, MAX_FILES),
        more: files.length > MAX_FILES,
        ...(commits ? { commits } : {}),
      };
    } catch (error) {
      if (error instanceof GitError) throw new ProjectError(409, error.message);
      throw error;
    }
  }

  /** Sends the project's branch to origin, never forced; the queue then marks what went. */
  async push(folder: string): Promise<void> {
    this.#present(folder);
    try {
      if (this.#options.queue) await this.#options.queue.push(folder);
      else await pushBranch(folder);
    } catch (error) {
      if (error instanceof QueueError) throw new ProjectError(error.status, error.message);
      if (error instanceof GitError)
        throw new ProjectError(
          409,
          `Push failed: ${error.message.replace(/^git push failed: /, "")}`,
        );
      throw error;
    } finally {
      // A read that began before the push finished would show the old count; start afresh.
      this.#gitRead = undefined;
    }
  }

  #present(folder: string): void {
    const project = this.list().find((p) => p.folder === folder);
    if (!project) throw new ProjectError(404, "No such project");
    if (project.missing) throw new ProjectError(409, `${project.name} isn't there now`);
  }

  /** Adds a git project's top folder. `input` may start with ~ for the home folder. */
  add(input: string): Promise<ProjectInfo> {
    return this.#serial(async () => {
      if (!this.#options.canAdd) throw new ProjectError(403, "Adding projects in the app is off");
      if (this.#added.length >= MAX_PROJECTS) {
        throw new ProjectError(409, `You can add at most ${MAX_PROJECTS} projects`);
      }
      const folder = await this.#check(this.#expand(input), { adding: true });
      const known = this.list().find((p) => p.folder === folder);
      if (known) throw new ProjectError(409, `${known.name} is already a project`);
      let real: string;
      try {
        real = await this.#options.processes.addProject(folder);
      } catch (error) {
        throw new ProjectError(409, error instanceof Error ? error.message : String(error));
      }
      // A folder swapped for a link after the check would point somewhere that wasn't checked.
      if (real !== folder) {
        this.#options.processes.removeProject(real);
        throw new ProjectError(409, "The folder changed while it was being added: try again");
      }
      const next = [...this.#added, { folder, addedAt: this.#options.now?.() ?? Date.now() }];
      try {
        await writeSaved(this.#options.file, next);
      } catch (error) {
        this.#options.processes.removeProject(folder);
        throw error;
      }
      this.#added = next;
      this.#options.queue?.addProject(folder);
      this.#changed();
      return this.list().find((p) => p.folder === folder) as ProjectInfo;
    });
  }

  /**
   * Removes an added folder, once nothing runs there. Its allowed commands go too, so adding
   * it again later gives agents nothing they had before without asking.
   */
  remove(folder: string): Promise<void> {
    return this.#serial(async () => {
      if (this.#startup.includes(folder)) {
        throw new ProjectError(
          409,
          "That project is set with CROSSWISE_PROJECTS when Crosswise starts",
        );
      }
      if (!this.#added.some((p) => p.folder === folder))
        throw new ProjectError(404, "No such project");
      const { processes, queue, rules } = this.#options;
      const missing = this.#missing.has(folder);
      if (!missing) {
        try {
          queue?.removeProject(folder);
          processes.removeProject(folder);
        } catch (error) {
          // The queue may have let go already; take it back so nothing is half removed.
          queue?.addProject(folder);
          throw new ProjectError(409, error instanceof Error ? error.message : String(error));
        }
      }
      const next = this.#added.filter((p) => p.folder !== folder);
      await writeSaved(this.#options.file, next);
      this.#added = next;
      this.#missing.delete(folder);
      const inside = (cwd: string) => cwd === folder || cwd.startsWith(folder + sep);
      for (const rule of rules.list().filter((r) => inside(r.cwd))) await rules.remove(rule.id);
      this.#changed();
    });
  }

  /**
   * Git projects found in the usual places in the home folder, for picking one instead of
   * typing a path on a phone. Looks three folders deep at most, and stops early when there are
   * many.
   */
  async candidates(): Promise<string[]> {
    const found: string[] = [];
    const taken = new Set(this.list().map((p) => p.folder));
    let visited = 0;
    const deadline = Date.now() + 2000;
    const walk = async (folder: string, depth: number): Promise<void> => {
      if (depth > 3 || found.length >= 100 || visited >= 5000 || Date.now() > deadline) return;
      visited++;
      let entries: import("node:fs").Dirent[];
      try {
        entries = await readdir(folder, { withFileTypes: true });
      } catch {
        return;
      }
      if (depth > 0 && entries.some((e) => e.name === ".git")) {
        if (!taken.has(folder) && !this.#isReserved(folder)) found.push(folder);
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP.has(entry.name)) continue;
        await walk(join(folder, entry.name), depth + 1);
      }
    };
    await walk(this.#home, 0);
    return found.sort((a, b) => a.localeCompare(b));
  }

  #expand(input: string): string {
    const text = input.trim();
    if (text === "~" || text.startsWith("~/")) return join(this.#options.home, text.slice(1));
    return text;
  }

  #isReserved(folder: string): boolean {
    return this.#reserved.some(
      (r) => folder === r || folder.startsWith(r + sep) || r.startsWith(folder + sep),
    );
  }

  /** Returns the real path of a folder that may be a project, or says why it can't. */
  async #check(folder: string, { adding }: { adding: boolean }): Promise<string> {
    if (!folder || !isAbsolute(folder)) {
      throw new ProjectError(400, "Give the folder's full path, like ~/code/my-app");
    }
    let real: string;
    try {
      real = await realpath(folder);
    } catch {
      throw new ProjectError(400, `There's no folder at ${folder}`);
    }
    if (!(await stat(real)).isDirectory()) throw new ProjectError(400, `${folder} isn't a folder`);
    const inHome = relative(this.#home, real);
    if (!inHome || inHome.startsWith("..") || isAbsolute(inHome)) {
      throw new ProjectError(400, "Only folders inside your home folder can be projects");
    }
    if (inHome.split(sep).some((part) => part.startsWith("."))) {
      throw new ProjectError(400, "Hidden folders can't be projects");
    }
    if (this.#isReserved(real)) throw new ProjectError(400, "That folder is Crosswise's own");
    let top: string;
    try {
      top = (await git(real, ["rev-parse", "--show-toplevel"])).trim();
    } catch (error) {
      if (error instanceof GitError) {
        throw new ProjectError(
          400,
          `${basename(real)} isn't a git project: run git init in it first`,
        );
      }
      throw error;
    }
    const realTop = await realpath(top);
    if (realTop !== real) {
      throw new ProjectError(
        400,
        `That folder is inside the git project ${realTop}: add that one instead`,
      );
    }
    if (adding) {
      const overlap = this.list().find(
        (p) => real.startsWith(p.folder + sep) || p.folder.startsWith(real + sep),
      );
      if (overlap) throw new ProjectError(409, `It overlaps the project ${overlap.name}`);
    }
    return real;
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#writes.then(work, work);
    this.#writes = run.catch(() => {});
    return run;
  }

  #changed(): void {
    this.#options.onChange?.(this.list());
  }
}

async function readSaved(file: string): Promise<Saved[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const data: unknown = JSON.parse(text);
  const list = (data as { projects?: unknown })?.projects;
  if (!Array.isArray(list)) throw new Error(`${file} isn't a projects file`);
  return list.filter(
    (p): p is Saved =>
      typeof p?.folder === "string" && isAbsolute(p.folder) && typeof p?.addedAt === "number",
  );
}

/** Written whole to a new file, then renamed over the old one, so a crash never leaves half. */
async function writeSaved(file: string, projects: Saved[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify({ v: 1, projects }, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}
