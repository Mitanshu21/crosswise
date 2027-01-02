import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

/**
 * How Crosswise reads a command before it decides whether to ask: as one plain command, the way
 * /bin/sh would split it. Anything sh would treat as more than one command, a redirect or a
 * substitution isn't plain, so it always asks, and a standing yes for one command can't carry
 * another.
 */
export interface Parsed {
  /** The words, quotes removed. */
  words: string[];
  /** True when a word has *, ? or [ outside quotes, which sh would expand to file names. */
  globs: boolean;
}

/** Characters sh gives a meaning outside quotes: separators, pipes, redirects, substitutions. */
const SPECIAL = new Set([";", "&", "|", "<", ">", "`", "$", "(", ")", "\\", "{", "}", "!"]);
/** Inside double quotes sh still expands these. */
const SPECIAL_IN_DOUBLE = new Set(["$", "`", "\\", "!"]);

/** The words of `text`, or why it isn't one plain command. */
export function parseCommand(text: string): Parsed | { error: string } {
  // Letters, digits, punctuation and spaces only: no tabs, newlines, control or hidden characters.
  if (!/^[\x20-\x7e]*$/.test(text)) {
    return { error: "it has hidden or non-ASCII characters" };
  }
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  let globs = false;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = undefined;
      else if (quote === '"' && SPECIAL_IN_DOUBLE.has(char)) {
        return { error: "it uses shell syntax such as variables or substitutions" };
      } else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
    } else if (char === " ") {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else if (SPECIAL.has(char) || (char === "#" && !inWord) || (char === "~" && !inWord)) {
      return { error: "it uses shell syntax such as pipes, redirects, variables or ;" };
    } else {
      if (char === "*" || char === "?" || char === "[") globs = true;
      word += char;
      inWord = true;
    }
  }
  if (quote) return { error: "a quote isn't closed" };
  if (inWord) words.push(word);
  if (words.length === 0) return { error: "the command is empty" };
  // `NAME=value command` sets the environment, which can change what the command runs.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] as string)) {
    return { error: "it sets environment variables" };
  }
  return { words, globs };
}

/** A value that points outside the folder by its text: an absolute path, a home path or `..`. */
function pointsOut(value: string): boolean {
  return value.startsWith("/") || value.startsWith("~") || value.split("/").includes("..");
}

/**
 * The parts of the words that may be paths: each word, the value after `=` in a long flag, and
 * what follows the letters of a short one, as `/etc/x` in `-f/etc/x`.
 */
function pathParts(words: readonly string[]): string[] {
  return words.flatMap((word) => {
    if (!word.startsWith("-")) return [word];
    const value = word.includes("=")
      ? word.slice(word.indexOf("=") + 1)
      : word.replace(/^-+[A-Za-z0-9]*/, "");
    return value ? [value] : [];
  });
}

/** Programs that always ask and can never be allowed for good, with what they can do. */
const NEVER: Record<string, string> = {
  sudo: "runs as another user",
  su: "runs as another user",
  doas: "runs as another user",
  rm: "deletes files",
  rmdir: "deletes folders",
  shred: "deletes files",
  dd: "writes raw data",
  mkfs: "formats disks",
  chmod: "changes permissions",
  chown: "changes owners",
  chgrp: "changes owners",
  curl: "uses the network",
  wget: "uses the network",
  ssh: "uses the network",
  scp: "uses the network",
  sftp: "uses the network",
  rsync: "copies files, often over the network",
  nc: "uses the network",
  ncat: "uses the network",
  netcat: "uses the network",
  telnet: "uses the network",
  ftp: "uses the network",
  docker: "runs containers",
  podman: "runs containers",
  kubectl: "changes clusters",
  brew: "installs software",
  apt: "installs software",
  "apt-get": "installs software",
  yum: "installs software",
  dnf: "installs software",
  pacman: "installs software",
  snap: "installs software",
  port: "installs software",
  pip: "installs software",
  pip3: "installs software",
  pipx: "installs software",
  uv: "installs software",
  poetry: "installs software",
  gem: "installs software",
  npx: "downloads and runs packages",
  bunx: "downloads and runs packages",
  kill: "stops processes",
  killall: "stops processes",
  pkill: "stops processes",
  shutdown: "turns off the computer",
  reboot: "restarts the computer",
  launchctl: "changes system services",
  systemctl: "changes system services",
  crontab: "schedules commands",
  security: "reads the keychain",
  osascript: "controls other apps",
  open: "opens other apps and links",
  eval: "runs other commands",
  exec: "runs other commands",
  sh: "runs other commands",
  bash: "runs other commands",
  zsh: "runs other commands",
  fish: "runs other commands",
  dash: "runs other commands",
  env: "runs other commands",
  xargs: "runs other commands",
  nohup: "runs other commands",
  time: "runs other commands",
  timeout: "runs other commands",
  nice: "runs other commands",
  watch: "runs other commands",
  command: "runs other commands",
  builtin: "runs other commands",
};

/** git subcommands that always ask: they send, fetch, rewrite or change settings. */
const GIT_NEVER = new Set([
  "push",
  "pull",
  "fetch",
  "clone",
  "remote",
  "config",
  "reset",
  "clean",
  "rebase",
  "filter-branch",
  "filter-repo",
  "submodule",
  "gc",
  "prune",
  "reflog",
  "update-ref",
  "worktree",
  "credential",
  "send-email",
  "daemon",
  "lfs",
  // These can throw away work that isn't committed.
  "checkout",
  "restore",
  "stash",
  "rm",
]);

/** Flags that delete with git branch and git tag. */
const GIT_DELETES = ["-d", "-D", "--delete", "-m", "-M", "--move", "-f", "--force"];

/** Package manager subcommands that always ask: they install, publish, or run downloaded code. */
const PACKAGE_NEVER = new Set([
  "install",
  "i",
  "add",
  "ci",
  "remove",
  "rm",
  "uninstall",
  "un",
  "update",
  "up",
  "upgrade",
  "publish",
  "unpublish",
  "exec",
  "dlx",
  "x",
  "create",
  "init",
  "link",
  "unlink",
  "login",
  "logout",
  "adduser",
  "token",
  "config",
  "set",
  "owner",
  "deprecate",
]);

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);

/** The subcommand after any leading flags, like `build` in `pnpm --filter web build`. */
function subcommand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--filter" || arg === "-F" || arg === "-C" || arg === "--dir") i++;
    else if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

/**
 * Why `command` must ask every time, or undefined when the person may allow it for good in a
 * project. Allowing replays the exact text, so a standing yes never covers anything else.
 */
export function neverSaved(command: string): string | undefined {
  const parsed = parseCommand(command.trim());
  if ("error" in parsed) return parsed.error;
  const [program = "", ...args] = parsed.words;
  const name = program.split("/").at(-1) ?? program;
  if (Object.hasOwn(NEVER, name)) return `${name} ${NEVER[name]}`;
  if (name === "git") {
    const sub = args[0];
    if (sub === undefined || sub.startsWith("-"))
      return "git options before the command can change what it runs";
    if (GIT_NEVER.has(sub)) return `git ${sub} can send, fetch, rewrite or throw away your work`;
    if ((sub === "branch" || sub === "tag") && args.some((arg) => GIT_DELETES.includes(arg))) {
      return `git ${sub} with ${args.find((arg) => GIT_DELETES.includes(arg))} deletes or renames`;
    }
  }
  if (PACKAGE_MANAGERS.has(name)) {
    const sub = subcommand(args);
    if (sub && PACKAGE_NEVER.has(sub))
      return `${name} ${sub} installs, publishes or runs downloaded code`;
  }
  if (name === "cargo" && (args[0] === "install" || args[0] === "publish" || args[0] === "login")) {
    return `cargo ${args[0]} installs or publishes`;
  }
  if (name === "go" && (args[0] === "install" || args[0] === "get"))
    return `go ${args[0]} installs`;
  if (/^python[0-9.]*$/.test(name) && args.includes("pip")) return "pip installs software";
  if (
    /\b(drop|truncate)\s+(table|database|schema)\b|\bdelete\s+from\b/i.test(parsed.words.join(" "))
  ) {
    return "it deletes data";
  }
  if (pointsOut(program) || pathParts(args).some(pointsOut)) {
    return "it names a place outside the project";
  }
  return undefined;
}

type ArgCheck = (args: readonly string[]) => boolean;

/** Short flags, one letter each, as in -rnR, or -F in -F10. */
const letters = (args: readonly string[]) =>
  args.flatMap((arg) => [...(/^-([A-Za-z]+)/.exec(arg)?.[1] ?? "")]);
const without =
  (long: readonly string[], short = "") =>
  (args: readonly string[]) =>
    !args.some((arg) => long.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) &&
    !letters(args).some((letter) => short.includes(letter));

/** Read-only programs that run without asking, each with the flags that would let it write. */
const READ_ONLY: Record<string, ArgCheck> = {
  pwd: (args) => args.length === 0,
  ls: without(["--dereference"], "L"),
  cat: () => true,
  head: () => true,
  wc: () => true,
  stat: () => true,
  du: without(["--dereference"], "L"),
  tail: without(["--follow", "--retry"], "fF"),
  file: without([], "C"),
  tree: without([], "ol"),
  // -R follows links to files outside the project.
  grep: without(["--dereference-recursive"], "R"),
  egrep: without(["--dereference-recursive"], "R"),
  fgrep: without(["--dereference-recursive"], "R"),
  // --pre runs a program on each file, -z runs decompressors, -L follows links.
  rg: without(["--pre", "--pre-glob", "--search-zip", "--follow"], "zL"),
  find: (args) =>
    !args.some((arg) =>
      [
        "-exec",
        "-execdir",
        "-ok",
        "-okdir",
        "-delete",
        "-fprint",
        "-fprint0",
        "-fprintf",
        "-fls",
        "-L",
        "-H",
        "-follow",
      ].includes(arg),
    ),
};

/** Programs whose first plain word is a pattern to search for, not a path. */
const SEARCHES = new Set(["grep", "egrep", "fgrep", "rg"]);

/** git commands that only read, with what may follow them. */
const GIT_READ: Record<string, ArgCheck> = {
  status: () => true,
  log: () => true,
  diff: () => true,
  show: () => true,
  blame: () => true,
  grep: () => true,
  "ls-files": () => true,
  "rev-parse": () => true,
  describe: () => true,
  branch: (args) =>
    args.every((arg) =>
      ["-a", "-r", "-v", "-vv", "--all", "--remotes", "--list", "--show-current"].includes(arg),
    ),
  tag: (args) => args.every((arg) => arg === "-l" || arg === "--list"),
};

/** git settings in the repository itself that make reading commands run a program. */
const GIT_RUNS =
  /^(core\.(fsmonitor|pager|hookspath)|diff\.external|diff\..+\.(textconv|command)|pager\..+|filter\..+|include\.path|includeif\..+)$/i;

/** True when the repository's own git settings can make a read run a program. */
async function gitRunsPrograms(folder: string): Promise<boolean> {
  return new Promise((done) => {
    execFile(
      "git",
      ["config", "--show-scope", "--includes", "--list"],
      {
        cwd: folder,
        timeout: 3000,
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
      },
      (error, stdout) => {
        // Outside a repository git reads nothing of its own, and the command fails by itself.
        if (error) return done(false);
        done(
          stdout.split("\n").some((line) => {
            const [scope = "", entry = ""] = line.split("\t");
            const key = entry.split("=")[0] ?? "";
            // The person's own settings for this computer are theirs; a repository's aren't.
            return scope !== "global" && scope !== "system" && GIT_RUNS.test(key);
          }),
        );
      },
    );
  });
}

/** True when every path the words name that exists is, through any links, inside `folder`. */
async function staysInside(folder: string, words: readonly string[]): Promise<boolean> {
  const root = await realpath(folder);
  for (const part of pathParts(words)) {
    if (!part || pointsOut(part)) return false;
    const real = await realpath(resolve(root, part)).catch(() => undefined);
    if (!real) continue;
    const rel = relative(root, real);
    if (rel.startsWith("..") || isAbsolute(rel)) return false;
  }
  return true;
}

/**
 * True for a command that only reads inside `folder`, the real folder it runs in: a short list
 * of programs, with the flags that write, run other programs or follow links outside refused.
 * Those run without asking. Globs ask, since sh can expand them to names that are flags.
 */
export async function readsOnly(command: string, folder: string): Promise<boolean> {
  const parsed = parseCommand(command.trim());
  if ("error" in parsed || parsed.globs) return false;
  const [program = "", ...args] = parsed.words;
  let words = args;
  if (program === "git") {
    const [sub = "", ...rest] = args;
    const check = Object.hasOwn(GIT_READ, sub) ? GIT_READ[sub] : undefined;
    // --output writes a file; --ext-diff and --textconv run programs git settings name.
    const runs = without(["--output", "--ext-diff", "--textconv", "--exec"], "");
    if (!check?.(rest) || !runs(rest) || (await gitRunsPrograms(folder))) return false;
    words = rest;
  } else {
    const check = Object.hasOwn(READ_ONLY, program) ? READ_ONLY[program] : undefined;
    if (!check?.(args)) return false;
    // With -e or -f the patterns come from flags, so every plain word is a path.
    const patterns =
      letters(args).some((letter) => letter === "e" || letter === "f") ||
      args.some((arg) => /^--(regexp|file)\b/.test(arg));
    if (SEARCHES.has(program) && !patterns) {
      const at = args.findIndex((arg) => !arg.startsWith("-"));
      if (at >= 0) words = args.filter((_, i) => i !== at);
    }
  }
  return staysInside(folder, words);
}

/** The test and build commands most projects have, which run the project's own scripts. */
const BUILD: Record<string, (args: readonly string[]) => boolean> = {
  npm: packageScript,
  pnpm: packageScript,
  yarn: packageScript,
  bun: packageScript,
  cargo: (args) =>
    args.length === 1 && ["test", "build", "check", "clippy"].includes(args[0] ?? ""),
  go: (args) => ["test ./...", "build ./...", "vet ./..."].includes(args.join(" ")),
  make: (args) => args.length === 1 && ["test", "build", "check", "lint"].includes(args[0] ?? ""),
  tsc: (args) => args.join(" ") === "--noEmit",
  vitest: (args) => args.join(" ") === "run",
  pytest: (args) => args.length === 0,
};

const SCRIPTS = new Set(["test", "t", "build", "lint", "typecheck", "check"]);

function packageScript(args: readonly string[]): boolean {
  let rest = args;
  if (
    (rest[0] === "--filter" || rest[0] === "-F") &&
    /^[A-Za-z0-9@][\w@./-]*$/.test(rest[1] ?? "")
  ) {
    rest = rest.slice(2);
  }
  if (rest[0] === "run") rest = rest.slice(1);
  const [script = "", ...extra] = rest;
  return (
    extra.length === 0 &&
    (SCRIPTS.has(script) || /^(test|build|lint|typecheck):[\w-]+$/.test(script))
  );
}

/** True for a project's own test, build, lint or type check, written plainly. */
export function buildsOrTests(command: string): boolean {
  const parsed = parseCommand(command.trim());
  if ("error" in parsed || parsed.globs) return false;
  const [program = "", ...args] = parsed.words;
  const check = Object.hasOwn(BUILD, program) ? BUILD[program] : undefined;
  return check?.(args) ?? false;
}

/** Flags that make a command run another program, which a pattern must never let through. */
const RUNS_PROGRAMS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "--pre",
  "--exec",
  "--upload-pack",
  "--receive-pack",
]);

/**
 * Why `pattern`, such as `pnpm test *`, can't be saved, or undefined when it can. It needs a
 * program and at least one more fixed word, the last not a flag, so `node *` or `python -c *`
 * never covers any code at all.
 */
export function patternRisk(pattern: string): string | undefined {
  const text = pattern.trim();
  if (!text.endsWith(" *")) return "a pattern ends with a space and *";
  const fixed = text.slice(0, -2).trim();
  const risk = neverSaved(fixed);
  if (risk) return risk;
  const parsed = parseCommand(fixed);
  if ("error" in parsed) return parsed.error;
  if (parsed.globs) return "only the last word of a pattern can be *";
  if (parsed.words.length < 2) return "a pattern needs the program and at least one more word";
  if ((parsed.words.at(-1) as string).startsWith("-")) return "a pattern can't end with a flag";
  return undefined;
}

/**
 * True when `command` is `pattern`'s fixed words, in order, followed by anything plain: no shell
 * syntax or globs, nothing that always asks, nothing outside the project and no flag that runs
 * another program.
 */
export function matchesPattern(pattern: string, command: string): boolean {
  if (patternRisk(pattern)) return false;
  const fixed = parseCommand(pattern.trim().slice(0, -2).trim());
  const parsed = parseCommand(command.trim());
  if ("error" in fixed || "error" in parsed || parsed.globs || neverSaved(command)) return false;
  const head = parsed.words.slice(0, fixed.words.length);
  const rest = parsed.words.slice(fixed.words.length);
  return (
    head.length === fixed.words.length &&
    head.every((word, i) => word === fixed.words[i]) &&
    !rest.some((word) => RUNS_PROGRAMS.has(word.split("=")[0] as string))
  );
}

/** The pattern a card offers for `command`: its first two words and *, when that can be saved. */
export function patternFor(command: string): string | undefined {
  const parsed = parseCommand(command.trim());
  if ("error" in parsed || parsed.words.length < 2) return undefined;
  // Quoted words would read back differently, so the pattern keeps only plain ones.
  const [first, second] = parsed.words as [string, string];
  if (!/^[\w@./:+=,-]+$/.test(first) || !/^[\w@./:+=,-]+$/.test(second)) return undefined;
  const pattern = `${first} ${second} *`;
  return patternRisk(pattern) ? undefined : pattern;
}
