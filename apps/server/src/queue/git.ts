import { execFile } from "node:child_process";
import { basename } from "node:path";
import { scrubEnv } from "@crosswise/shell";
import type { ProjectGit } from "./types.js";

export class GitError extends Error {
  override readonly name = "GitError";
  constructor(
    readonly args: readonly string[],
    readonly code: number | null,
    readonly stderr: string,
  ) {
    super(`git ${args[0]} failed: ${stderr.trim().split("\n").at(-1) || `exit ${code}`}`);
  }
}

export interface DiffStat {
  files: number;
  added: number;
  removed: number;
  /** The changed paths, at most 200. */
  paths: string[];
  /** Files deleted, and files git counts no lines in, such as images. */
  deleted?: number;
  binary?: number;
}

/** Settings given to every git call: no pager, no prompt, and no hooks from the repository. */
const SAFE = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "color.ui=false",
];

/**
 * Runs git in `cwd`. Pushing needs the person's own credentials, so the environment is theirs,
 * minus settings whose names look like secrets; git never waits for a password it can't get.
 */
export function git(
  cwd: string,
  args: readonly string[],
  options: { timeoutMs?: number; maxBuffer?: number } = {},
): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    ...scrubEnv(process.env),
    GIT_TERMINAL_PROMPT: "0",
    // Reading the status often must not hold the lock the person's own git commands need.
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
  };
  for (const name of ["SSH_AUTH_SOCK", "GIT_SSH_COMMAND", "GIT_ASKPASS"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...SAFE, ...args],
      {
        cwd,
        env,
        timeout: options.timeoutMs ?? 60_000,
        maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof error.code === "number" ? error.code : null;
          reject(new GitError(args, code, stderr || error.message));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

/** Resolves to false when git exits 1, as `merge-base --is-ancestor` does for "no". */
export async function gitTest(cwd: string, args: readonly string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch (error) {
    if (error instanceof GitError && error.code === 1) return false;
    throw error;
  }
}

/** The folder's repository root, current branch (undefined when detached) and commit. */
export async function repoHead(
  cwd: string,
): Promise<{ root: string; branch?: string; sha: string }> {
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  const sha = (await git(cwd, ["rev-parse", "HEAD"])).trim();
  let branch: string | undefined;
  try {
    branch = (await git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"])).trim() || undefined;
  } catch {
    branch = undefined;
  }
  return { root, ...(branch ? { branch } : {}), sha };
}

/** The checked-out branch, also before its first commit; undefined when HEAD is detached. */
export async function currentBranch(cwd: string): Promise<string | undefined> {
  try {
    return (await git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"])).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Paths with changes not yet committed, untracked ones included, ignored ones not. */
export async function uncommitted(cwd: string): Promise<string[]> {
  return (await changedFiles(cwd)).map((file) => file.path);
}

/** Each uncommitted file with git's two-letter status, like " M" or "??". */
export async function changedFiles(cwd: string): Promise<Array<{ status: string; path: string }>> {
  const out = await git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const files: Array<{ status: string; path: string }> = [];
  const entries = out.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] as string;
    if (!entry) continue;
    files.push({ status: entry.slice(0, 2), path: entry.slice(3) });
    // A rename or copy is followed by its old path.
    if (entry[0] === "R" || entry[0] === "C") i++;
  }
  return files;
}

export async function diffStat(cwd: string, from: string, to: string): Promise<DiffStat> {
  const out = await git(cwd, ["diff", "--numstat", "-z", "--no-renames", from, to, "--"]);
  const stat: DiffStat = { files: 0, added: 0, removed: 0, paths: [], deleted: 0, binary: 0 };
  for (const line of out.split("\0")) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(line);
    if (!match) continue;
    stat.files++;
    if (match[1] === "-") stat.binary = (stat.binary ?? 0) + 1;
    stat.added += match[1] === "-" ? 0 : Number(match[1]);
    stat.removed += match[2] === "-" ? 0 : Number(match[2]);
    if (stat.paths.length < 200) stat.paths.push(match[3] as string);
  }
  const deleted = await git(cwd, [
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    "--diff-filter=D",
    from,
    to,
    "--",
  ]);
  stat.deleted = deleted.split("\0").filter(Boolean).length;
  return stat;
}

/** The change from `from` to `to` as a patch, cut at `maxChars` and saying so. */
export async function diffText(
  cwd: string,
  from: string,
  to: string,
  maxChars: number,
): Promise<{ text: string; cut: boolean }> {
  const out = await git(cwd, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    from,
    to,
    "--",
  ]);
  if (out.length <= maxChars) return { text: out, cut: false };
  return { text: out.slice(0, out.lastIndexOf("\n", maxChars) + 1), cut: true };
}

/** Commits everything in the folder, hooks off. Resolves to the new commit, or undefined. */
export async function commitAll(cwd: string, message: string): Promise<string | undefined> {
  await git(cwd, ["add", "-A"]);
  if (await gitTest(cwd, ["diff", "--cached", "--quiet"])) return undefined;
  await git(cwd, ["commit", "--no-verify", "-q", "-m", message]);
  return (await git(cwd, ["rev-parse", "HEAD"])).trim();
}

/** The branch's upstream, or origin's branch of the same name when none is set. */
async function upstreamOf(cwd: string, branch: string): Promise<string | undefined> {
  try {
    return (
      await git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{u}`])
    ).trim();
  } catch {
    // No upstream set, as on a branch made here: compare with origin's branch of the same name.
    const upstream = `refs/remotes/origin/${branch}`;
    return (await gitTest(cwd, ["rev-parse", "--verify", "-q", upstream])) ? upstream : undefined;
  }
}

/** Commits on the branch that its upstream doesn't have, newest first, at most `limit`. */
export async function unpushedCommits(
  cwd: string,
  branch: string,
  limit = 50,
): Promise<Array<{ sha: string; subject: string }> | undefined> {
  const upstream = await upstreamOf(cwd, branch);
  if (!upstream) return undefined;
  const out = await git(cwd, [
    "log",
    `--max-count=${limit}`,
    "--format=%h%x09%s",
    `${upstream}..${branch}`,
    "--",
  ]);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha = "", ...rest] = line.split("\t");
      return { sha, subject: rest.join("\t") };
    });
}

/** Commits on `branch` not yet on its upstream; undefined when it has no upstream. */
export async function unpushed(cwd: string, branch: string): Promise<number | undefined> {
  const upstream = await upstreamOf(cwd, branch);
  if (!upstream) return undefined;
  try {
    return Number((await git(cwd, ["rev-list", "--count", `${upstream}..${branch}`])).trim());
  } catch {
    return undefined;
  }
}

/** A project's branch, files not committed, commits not pushed, and whether it has an origin. */
export async function projectGit(folder: string): Promise<ProjectGit> {
  try {
    const branch = await currentBranch(folder);
    const count = (await uncommitted(folder)).length;
    const ahead = branch ? await unpushed(folder, branch) : undefined;
    return {
      folder,
      ...(branch ? { branch } : {}),
      uncommitted: count,
      ...(ahead !== undefined ? { unpushed: ahead } : {}),
      origin: await gitTest(folder, ["config", "--get", "remote.origin.url"]),
    };
  } catch {
    return { folder, uncommitted: 0, origin: false };
  }
}

/** Sends the checked-out branch to origin under the same name, never forced. */
export async function pushBranch(folder: string): Promise<string> {
  const branch = await currentBranch(folder);
  if (!branch) throw new GitError(["push"], 1, `${basename(folder)} isn't on a branch`);
  await git(folder, ["push", "-q", "origin", `${branch}:${branch}`], { timeoutMs: 120_000 });
  return branch;
}
