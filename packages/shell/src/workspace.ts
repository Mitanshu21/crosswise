import { execFile } from "node:child_process";
import { open, realpath, stat } from "node:fs/promises";
import { basename, matchesGlob, relative, resolve, sep } from "node:path";
import type { Tool } from "@crosswise/core";
import { z } from "zod";
import { defineTool } from "./tool.js";

/** Most characters a tool hands back per call, so one read can't fill the model's context. */
const MAX_OUTPUT = 24_000;
/** Largest file read_file opens. */
const MAX_FILE_BYTES = 2_000_000;
const MAX_FILES = 1000;

const path = z.string().min(1).max(1000);

/**
 * Files that usually hold secrets, such as .env files and private keys. They are never read or
 * searched, so their contents can't reach a model. Example files stay readable.
 */
const SECRET =
  /^(\.env(\..+)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx|jks|keystore))$/i;
const EXAMPLE = /^\.env\.(example|sample|template|dist)$/i;
export const looksSecret = (file: string): boolean => {
  const name = basename(file);
  return SECRET.test(name) && !EXAMPLE.test(name);
};

/**
 * Read-only tools for an agent with no shell of its own, held to `root`, the task's folder: a
 * path that leads outside it, through `..` or a symlink, is refused. They run without asking.
 */
export async function workspaceTools(root: string): Promise<Tool[]> {
  const base = await realpath(root);

  /** The real path of `input` inside the folder, or an error saying why not. */
  async function inside(input: string): Promise<string> {
    const full = resolve(base, input);
    let real: string;
    try {
      real = await realpath(full);
    } catch {
      throw new Error(`${input} doesn't exist`);
    }
    if (real !== base && !real.startsWith(base + sep)) {
      throw new Error(`${input} is outside the task folder`);
    }
    return real;
  }

  const git = (args: string[]) =>
    new Promise<{ code: number; stdout: string }>((done, fail) => {
      // No fsmonitor, so reading the file list can't start a program the repo names.
      execFile(
        "git",
        ["-c", "core.fsmonitor=false", ...args],
        { cwd: base, timeout: 20_000, maxBuffer: 8 * 1024 * 1024, env: gitEnv() },
        (error, stdout) => {
          const code = typeof error?.code === "number" ? error.code : error ? -1 : 0;
          if (code === -1) fail(new Error(`git ${args[0]} failed`));
          else done({ code, stdout });
        },
      );
    });

  const shown = (real: string) => relative(base, real) || ".";

  return [
    defineTool(
      {
        name: "read_file",
        description:
          "Reads a text file in the task folder, with line numbers. Long files come in parts: pass start_line for the next one.",
        readOnly: true,
        schema: z.object({
          path: path.describe("The file, relative to the task folder"),
          start_line: z.number().int().min(1).default(1).describe("First line to show"),
          line_count: z.number().int().min(1).max(2000).default(500).describe("Lines to show"),
        }),
      },
      async ({ path: file, start_line, line_count }) => {
        const real = await inside(file);
        const inRepo = relative(base, real);
        if (inRepo.split(sep).includes(".git") || looksSecret(real)) {
          throw new Error(`${file} may hold secrets, so it isn't read here`);
        }
        const info = await stat(real);
        if (!info.isFile()) throw new Error(`${file} isn't a file`);
        if (info.size > MAX_FILE_BYTES) throw new Error(`${file} is too big to read here`);
        const handle = await open(real);
        const bytes = await handle.readFile().finally(() => handle.close());
        if (bytes.subarray(0, 8000).includes(0)) throw new Error(`${file} isn't a text file`);
        const lines = bytes.toString("utf8").split("\n");
        if (lines.at(-1) === "") lines.pop();
        const first = Math.min(start_line, lines.length + 1);
        const part = lines.slice(first - 1, first - 1 + line_count);
        let text = part.map((line, i) => `${first + i}\t${line}`).join("\n");
        const last = first - 1 + part.length;
        if (text.length > MAX_OUTPUT)
          text = `${text.slice(0, MAX_OUTPUT)}\n[cut: ask for fewer lines]`;
        const more = last < lines.length ? `, more from line ${last + 1}` : "";
        return `${shown(real)}, lines ${first}-${last} of ${lines.length}${more}:\n${text}`;
      },
    ),
    defineTool(
      {
        name: "list_files",
        description:
          "Lists files in the task folder, tracked or new, leaving out what .gitignore ignores.",
        readOnly: true,
        schema: z.object({
          path: path.default(".").describe("A folder in the task folder"),
          pattern: z.string().max(200).optional().describe('A glob, like "**/*.ts"'),
        }),
      },
      async ({ path: folder, pattern }) => {
        const real = await inside(folder);
        const { stdout } = await git([
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--exclude-standard",
          "--",
          real,
        ]);
        let files = [...new Set(stdout.split("\0").filter(Boolean))].sort();
        if (pattern) files = files.filter((file) => matchesGlob(file, pattern));
        if (files.length === 0) return "No files.";
        const more = files.length > MAX_FILES ? `\n[${files.length - MAX_FILES} more]` : "";
        return files.slice(0, MAX_FILES).join("\n") + more;
      },
    ),
    defineTool(
      {
        name: "search",
        description:
          "Searches text files in the task folder for a regular expression (extended syntax) and lists matching lines with their file and line number.",
        readOnly: true,
        schema: z.object({
          pattern: z.string().min(1).max(500),
          path: path.default(".").describe("A folder or file in the task folder"),
          ignore_case: z.boolean().default(false),
        }),
      },
      async ({ pattern, path: where, ignore_case }) => {
        const real = await inside(where);
        // --null separates file name and line number with NUL, so a colon in a name can't mislead.
        const args = ["grep", "-n", "-I", "-E", "--untracked", "--no-color", "--null"];
        if (ignore_case) args.push("-i");
        const { code, stdout } = await git([...args, "-e", pattern, "--", real]);
        if (code !== 0 && code !== 1) throw new Error("The search failed; check the pattern");
        const lines = stdout
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split("\0"))
          .filter(([file]) => file !== undefined && !looksSecret(file))
          // Each match is file, line number and text, each ending in NUL but the text.
          .map(([file, line, ...text]) => `${file}:${line}:${text.join("\0")}`);
        if (lines.length === 0) return "No matches.";
        const text = lines.join("\n");
        return text.length > MAX_OUTPUT
          ? `${text.slice(0, text.lastIndexOf("\n", MAX_OUTPUT))}\n[more matches: narrow the search]`
          : text;
      },
    ),
  ];
}

/** Git with nothing from the person's environment that could point it elsewhere. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" };
  for (const name of ["PATH", "HOME", "TMPDIR"])
    if (process.env[name]) env[name] = process.env[name];
  return env;
}
