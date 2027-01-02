// `pnpm start`: from a fresh clone to a running Crosswise in one command. It installs and builds
// only when something changed, picks the sign-ins you have for Claude and GPT, and with --phone
// sets up Tailscale for your phone. Plain Node with no dependencies, so it runs before `pnpm install`.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MIN_NODE = [22, 19];
const MAC_TAILSCALE = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
/** The ChatGPT app for Mac brings its own Codex, off the PATH; the server finds it there too. */
const codexInApp = (home) =>
  ["/Applications", join(home, "Applications")].map((folder) =>
    join(folder, "ChatGPT.app/Contents/Resources/codex-cli/bin/codex"),
  );
const SKIP = new Set(["node_modules", "dist", ".git"]);

/** True when this Node is older than Crosswise needs. */
export function nodeTooOld(version) {
  const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
  return major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1]);
}

/** The newest change time among these files and folders, skipping installs and builds. */
export function newestChange(paths) {
  let newest = 0;
  const visit = (path) => {
    let info;
    try {
      info = statSync(path);
    } catch {
      return;
    }
    if (!info.isDirectory()) {
      newest = Math.max(newest, info.mtimeMs);
      return;
    }
    for (const entry of readdirSync(path)) if (!SKIP.has(entry)) visit(join(path, entry));
  };
  for (const path of paths) visit(path);
  return newest;
}

const stampTime = (file) => {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};
const manifests = (root) => [
  join(root, "package.json"),
  join(root, "pnpm-lock.yaml"),
  ...["apps", "packages"].flatMap((group) => {
    try {
      return readdirSync(join(root, group)).map((name) => join(root, group, name, "package.json"));
    } catch {
      return [];
    }
  }),
];

/** Install when nothing is installed yet, or a package list changed since the last install. */
export function needsInstall(root) {
  const stamp = stampTime(join(root, "node_modules", ".crosswise-install"));
  return stamp === 0 || newestChange(manifests(root)) > stamp;
}

/** Build when there is no build yet, or any source changed since the last one. */
export function needsBuild(root) {
  const stamp = stampTime(join(root, "node_modules", ".crosswise-build"));
  const built =
    existsSync(join(root, "apps", "server", "dist", "main.js")) &&
    existsSync(join(root, "apps", "web", "dist", "index.html"));
  if (!built || stamp === 0) return true;
  return (
    newestChange([
      join(root, "apps"),
      join(root, "packages"),
      join(root, "tsconfig.base.json"),
      ...manifests(root),
    ]) > stamp
  );
}

/** Where `name` is on the PATH, or at one of `extra`, or undefined. */
export function findCommand(name, env, extra = []) {
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? ["", ".cmd", ".exe"] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const path = join(dir, name + ext);
      try {
        if (statSync(path).isFile()) return path;
      } catch {}
    }
  }
  return extra.find((path) => existsSync(path));
}

const HOW_TO = {
  claude: "install Claude Code and run claude auth login, or add an Anthropic API key in Settings",
  gpt: "install Codex and run codex login, or add an OpenAI API key in Settings",
};

/** The environment settings that decide a side, so the app can't change it. */
const CLAUDE_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_PROFILE"];

/**
 * How each side reaches its model. What you set in the environment wins, then your choice in the
 * app (`saved`, with `keys` it keeps), then an API key, then the CLI you're signed in to. With only
 * one, that one reviews its own work; with none, Crosswise still starts, so the app can set one
 * up. Returns the settings to add, a line for each side, and which sides the environment decides.
 */
export function chooseModels(env, { has, antProfile, saved = {}, keys = {} }) {
  const set = {};
  const fixed = {};
  const claude = () => {
    if (env.CROSSWISE_CLAUDE_CODE !== undefined) {
      fixed.claude = "CROSSWISE_CLAUDE_CODE";
      return env.CROSSWISE_CLAUDE_CODE === "1"
        ? "Claude: your Claude subscription, through Claude Code"
        : "Claude: the Anthropic API";
    }
    const named = CLAUDE_ENV.find((name) => env[name]);
    if (named) {
      fixed.claude = named;
      return "Claude: the Anthropic API, with your key";
    }
    if (saved.claude === "off") return undefined;
    if (saved.claude === "subscription" || (!saved.claude && has("claude"))) {
      set.CROSSWISE_CLAUDE_CODE = "1";
      return "Claude: your Claude subscription, through Claude Code";
    }
    if (saved.claude === "key" && keys.anthropic) {
      Object.assign(set, { CROSSWISE_CLAUDE_CODE: "0", ANTHROPIC_API_KEY: keys.anthropic });
      return "Claude: the Anthropic API, with the key saved in the app";
    }
    if (antProfile && (!saved.claude || saved.claude === "key")) {
      set.CROSSWISE_CLAUDE_CODE = "0";
      return "Claude: the Anthropic API, with your ant sign-in";
    }
    return undefined;
  };
  const gpt = () => {
    if (env.CROSSWISE_CODEX !== undefined) {
      fixed.gpt = "CROSSWISE_CODEX";
      return env.CROSSWISE_CODEX === "1"
        ? "GPT: your ChatGPT plan, through Codex"
        : "GPT: the OpenAI API";
    }
    if (env.OPENAI_API_KEY) {
      fixed.gpt = "OPENAI_API_KEY";
      return "GPT: the OpenAI API, with your key";
    }
    if (saved.gpt === "off") return undefined;
    if (saved.gpt === "subscription" || (!saved.gpt && has("codex"))) {
      set.CROSSWISE_CODEX = "1";
      return "GPT: your ChatGPT plan, through Codex";
    }
    if (saved.gpt === "key" && keys.openai) {
      Object.assign(set, { CROSSWISE_CODEX: "0", OPENAI_API_KEY: keys.openai });
      return "GPT: the OpenAI API, with the key saved in the app";
    }
    return undefined;
  };
  const chosen = env.CROSSWISE_ONE_AI?.trim().toLowerCase();
  if (chosen === "claude") fixed.gpt = "CROSSWISE_ONE_AI";
  if (chosen === "gpt") fixed.claude = "CROSSWISE_ONE_AI";
  const found = {
    claude: chosen === "gpt" ? undefined : claude(),
    gpt: chosen === "claude" ? undefined : gpt(),
  };
  const fixedList = Object.entries(fixed).map(([side, name]) => `${side}=${name}`);
  if (fixedList.length) set.CROSSWISE_AI_FIXED = fixedList.join(",");
  if (found.claude && found.gpt) return { set, lines: [found.claude, found.gpt], missing: [] };
  const only = found.claude ? "claude" : found.gpt ? "gpt" : undefined;
  if (!only) {
    set.CROSSWISE_ONE_AI = "none";
    return {
      set,
      lines: [],
      missing: [`Claude: ${HOW_TO.claude}.`, `GPT: ${HOW_TO.gpt}.`],
    };
  }
  const [name, other] = only === "claude" ? ["Claude", "gpt"] : ["GPT", "claude"];
  set.CROSSWISE_ONE_AI = only;
  return {
    set,
    lines: [
      found[only],
      `Only ${name} is set up, so ${name} reviews its own work in a fresh session: a same-AI review, which catches less than a second AI. To add ${other === "gpt" ? "GPT" : "Claude"}, ${HOW_TO[other]}.`,
    ],
    missing: [],
  };
}

/** The API keys saved in the app, from `file`. */
export function readKeys(file) {
  const value = readSettings(file);
  const pick = (name) => (typeof value[name] === "string" && value[name] ? value[name] : undefined);
  return {
    ...(pick("anthropic") ? { anthropic: pick("anthropic") } : {}),
    ...(pick("openai") ? { openai: pick("openai") } : {}),
  };
}

export function readSettings(file) {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function writePrivate(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function writeSettings(file, settings) {
  writePrivate(file, `${JSON.stringify(settings, null, 2)}\n`);
}

/** The token from the environment, or the one kept in `file`, made the first time. */
export function tokenFor(env, file) {
  if (env.CROSSWISE_TOKEN) return { token: env.CROSSWISE_TOKEN, created: false };
  try {
    const kept = readFileSync(file, "utf8").trim();
    if (kept) {
      chmodSync(file, 0o600);
      return { token: kept, created: false };
    }
  } catch {}
  const token = randomBytes(24).toString("hex");
  writePrivate(file, `${token}\n`);
  return { token, created: true };
}

/** This machine's Tailscale name and its owner's login, from `tailscale status --json`. */
export function tailnetSelf(text) {
  let status;
  try {
    status = JSON.parse(text);
  } catch {
    return { error: "Tailscale gave no status. Is it installed and running?" };
  }
  if (status.BackendState !== "Running") {
    return {
      error: "Tailscale isn't connected. Open Tailscale, sign in and connect, then try again.",
    };
  }
  const name = String(status.Self?.DNSName ?? "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (!name.endsWith(".ts.net")) {
    return { error: "This machine has no Tailscale name yet. Turn on MagicDNS for your tailnet." };
  }
  const login = status.User?.[String(status.Self?.UserID)]?.LoginName;
  const tagged = Array.isArray(status.Self?.Tags) && status.Self.Tags.length > 0;
  return { name, login: tagged ? undefined : login };
}

/**
 * What Serve already does on `port` of `name`: nothing ("free"), our own `target` ("ours"), or
 * something else, which is left alone.
 */
export function serveState(text, name, port, target) {
  let config = {};
  try {
    config = text.trim() ? JSON.parse(text) : {};
  } catch {
    return { state: "unknown" };
  }
  const web = config.Web?.[`${name}:${port}`];
  const proxy = web?.Handlers?.["/"]?.Proxy;
  if (proxy === target && Object.keys(web.Handlers).length === 1) return { state: "ours" };
  if (web || config.TCP?.[String(port)]) {
    return { state: "taken", what: proxy ? `it sends to ${proxy}` : "it's in use" };
  }
  return { state: "free" };
}

export function parseArgs(argv) {
  const options = { phone: undefined, help: false };
  for (const arg of argv) {
    if (arg === "--phone") options.phone = true;
    else if (arg === "--no-phone") options.phone = false;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg !== "--") return { error: `Unknown option ${arg}. Try pnpm start --help.` };
  }
  return options;
}

const HELP = `pnpm start            install and build when needed, then run Crosswise
pnpm start --phone    also open it to your phone over Tailscale (remembered)
pnpm start --no-phone stop sharing it over Tailscale

Your own CROSSWISE_* settings still work and win over what this picks.`;

function defaultRun(command, args, env) {
  const result = spawnSync(command, args, { env, encoding: "utf8", timeout: 20_000 });
  return {
    code: result.error ? 1 : (result.status ?? 1),
    stdout: result.stdout ?? "",
    stderr: result.error ? result.error.message : (result.stderr ?? ""),
  };
}

function defaultStep(command, args, env, cwd) {
  const result = spawnSync(command, args, {
    env,
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  return result.error ? 1 : (result.status ?? 1);
}

/** The server's exit code that asks `pnpm start` to run it again, as the app's Restart does. */
export const RESTART = 75;
let child;

/**
 * Runs the server, passing Ctrl+C and stop signals on, and exits the way it does, except that
 * when it exits with RESTART, `restart` runs it again.
 */
function defaultServe(main, env, restart) {
  if (!child) {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(signal, () => child?.kill(signal));
    }
  }
  child = spawn(process.execPath, [main], { env, stdio: "inherit" });
  child.on("exit", (code, signal) => {
    if (code === RESTART) {
      console.log("Restarting Crosswise…");
      const stopped = restart();
      if (stopped === undefined) return;
      process.exit(stopped);
    }
    process.exit(code ?? (signal ? 1 : 0));
  });
}

/** Returns an exit code when it stops before the server, and undefined once the server runs. */
export function start(argv, deps = {}) {
  const {
    root = join(dirname(fileURLToPath(import.meta.url)), ".."),
    env = process.env,
    home = homedir(),
    nodeVersion = process.version,
    platform = process.platform,
    log = (line) => console.log(line),
    run = defaultRun,
    step = defaultStep,
    serve = defaultServe,
    again = false,
    pnpm = env.npm_execpath
      ? [process.execPath, env.npm_execpath]
      : [findCommand("pnpm", env) ?? "pnpm"],
  } = deps;
  const fail = (message) => {
    log(message);
    return 1;
  };

  const options = parseArgs(argv);
  if (options.error) return fail(options.error);
  if (options.help) {
    log(HELP);
    return 0;
  }
  if (nodeTooOld(nodeVersion)) {
    return fail(
      `Crosswise needs Node ${MIN_NODE.join(".")} or newer; this is ${nodeVersion}. With nvm, run nvm install here, which reads .nvmrc.`,
    );
  }
  const git = findCommand("git", env);
  if (!git) return fail("Crosswise needs git, for its task queue. Install git and try again.");

  const stamp = (name) => writeFileSync(join(root, "node_modules", name), `${Date.now()}\n`);
  const [pnpmCommand, ...pnpmArgs] = pnpm;
  // A restart from the app runs what's built, so it takes seconds and changes no code.
  if (!again && needsInstall(root)) {
    log("Installing…");
    if (step(pnpmCommand, [...pnpmArgs, "install", "--frozen-lockfile"], env, root) !== 0) {
      return fail("pnpm install failed; see above.");
    }
    stamp(".crosswise-install");
  }
  if (!again && needsBuild(root)) {
    log("Building…");
    if (step(pnpmCommand, [...pnpmArgs, "build"], env, root) !== 0) {
      return fail("The build failed; see above.");
    }
    stamp(".crosswise-build");
  }

  const has = (name) =>
    Boolean(
      findCommand(name, env, name === "codex" && platform === "darwin" ? codexInApp(home) : []),
    );
  const config = env.XDG_CONFIG_HOME ?? join(home, ".config");
  const dataDir = join(home, ".crosswise");
  const settingsFile = join(dataDir, "start.json");
  const settings = readSettings(settingsFile);
  const models = chooseModels(env, {
    has,
    antProfile: existsSync(join(config, "anthropic")),
    saved: settings.ai && typeof settings.ai === "object" ? settings.ai : {},
    keys: readKeys(join(dataDir, "keys.json")),
  });
  const out = { ...env, ...models.set, CROSSWISE_RESTART: "1" };
  const port = Number(env.CROSSWISE_PORT ?? 8787);
  if (models.missing.length > 0) {
    log(
      [
        `No AI is set up yet. Open http://127.0.0.1:${port}/#/settings to pick Claude, GPT or both, or:`,
        ...models.missing,
      ].join("\n  "),
    );
  } else {
    log(models.lines.join("\n"));
  }
  const phone = options.phone ?? settings.phone === true;
  // A port you gave with --phone is kept, so it needn't be typed again.
  const appPort = Number(env.CROSSWISE_TAILSCALE_PORT ?? settings.port ?? 443);
  const previewPortOnTailnet = Number(env.CROSSWISE_TAILSCALE_PREVIEW_PORT ?? 8443);
  const previewOn = Boolean(env.CROSSWISE_PROJECTS) || env.CROSSWISE_ADD_PROJECTS !== "0";
  const shares = [
    [appPort, `http://127.0.0.1:${port}`],
    ...(previewOn
      ? [
          [
            previewPortOnTailnet,
            `http://127.0.0.1:${Number(env.CROSSWISE_PREVIEW_PORT ?? port + 1)}`,
          ],
        ]
      : []),
  ];
  const tailscale = findCommand("tailscale", env, platform === "darwin" ? [MAC_TAILSCALE] : []);

  if (options.phone === false) {
    if (tailscale && settings.phone) {
      const self = tailnetSelf(run(tailscale, ["status", "--json"], env).stdout);
      const current = run(tailscale, ["serve", "status", "--json"], env).stdout;
      for (const [onTailnet, target] of shares) {
        if (self.name && serveState(current, self.name, onTailnet, target).state === "ours") {
          run(tailscale, ["serve", `--https=${onTailnet}`, "off"], env);
        }
      }
      log("Stopped sharing Crosswise over Tailscale.");
    }
    writeSettings(settingsFile, { ...settings, phone: false });
  }

  let freePort;
  /** Shares Crosswise on the tailnet and adds its settings to `out`; returns why it couldn't. */
  const openToPhone = () => {
    const added = [];
    // What this run shared comes off again when a later port fails, so nothing is left half on.
    const undo = () => {
      for (const port of added) run(tailscale, ["serve", `--https=${port}`, "off"], env);
    };
    if (!tailscale) {
      return "Phone access needs Tailscale on this computer. Install it from tailscale.com, sign in and try again.";
    }
    const self = tailnetSelf(run(tailscale, ["status", "--json"], env).stdout);
    if (self.error) return self.error;
    const users = env.CROSSWISE_TAILSCALE_USERS ?? self.login;
    if (!users) {
      return "This machine is tagged in Tailscale, so it has no owner to let in. Set CROSSWISE_TAILSCALE_USERS to your Tailscale login and try again.";
    }
    const status = run(tailscale, ["serve", "status", "--json"], env);
    if (status.code !== 0) {
      return `Couldn't read Tailscale Serve's settings, so Crosswise changes nothing there:\n${(status.stderr || status.stdout).trim()}\nUpdating Tailscale may help.`;
    }
    for (const [onTailnet, target] of shares) {
      const { state, what } = serveState(status.stdout, self.name, onTailnet, target);
      if (state === "ours") continue;
      if (state === "unknown") {
        return "Couldn't read Tailscale Serve's settings, so Crosswise changes nothing there. Updating Tailscale may help.";
      }
      if (state === "taken") {
        const setting =
          onTailnet === appPort ? "CROSSWISE_TAILSCALE_PORT" : "CROSSWISE_TAILSCALE_PREVIEW_PORT";
        undo();
        if (onTailnet === appPort) freePort = onTailnet + 1;
        return again
          ? `Tailscale already shares port ${onTailnet} on this computer (${what}), so Crosswise leaves it alone.`
          : `Tailscale already shares port ${onTailnet} on this computer (${what}), so Crosswise leaves it alone. Pick a free one, such as ${setting}=${onTailnet + 1} pnpm start --phone.`;
      }
      const result = run(tailscale, ["serve", "--bg", `--https=${onTailnet}`, target], env);
      if (result.code !== 0) {
        undo();
        // A wait for Serve to be turned on ends in a timeout, with the link in what it printed.
        const said = [result.stderr, result.stdout].map((text) => text.trim()).filter(Boolean);
        return `tailscale serve failed:\n${said.join("\n")}\nIf it says Serve isn't enabled, open the link it gave, enable Serve with HTTPS (leave Funnel off), and ${again ? "turn on phone access again" : "run pnpm start --phone again"}.`;
      }
      added.push(onTailnet);
    }
    const { token, created } = tokenFor(env, join(dataDir, "token"));
    Object.assign(out, {
      CROSSWISE_TAILSCALE: env.CROSSWISE_TAILSCALE ?? self.name,
      CROSSWISE_TAILSCALE_USERS: users,
      CROSSWISE_TOKEN: token,
      CROSSWISE_SERVE_SET: "1",
      CROSSWISE_TAILSCALE_PORT: String(appPort),
    });
    // The server asks Tailscale who each phone is, so it must find the same CLI.
    if (tailscale === MAC_TAILSCALE)
      out.PATH = `${dirname(MAC_TAILSCALE)}${delimiter}${out.PATH ?? ""}`;
    if (options.phone) {
      writeSettings(settingsFile, {
        ...settings,
        phone: true,
        port: appPort === 443 ? undefined : appPort,
      });
    }
    // Shown once when it's new, since a terminal's history and logs keep what it prints.
    log(
      `Tailscale Serve shares Crosswise with ${users}'s devices only.\n` +
        (created
          ? `Access token, entered once on each device: ${token}\nIt's kept in ~/.crosswise/token.`
          : env.CROSSWISE_TOKEN
            ? "Access token: the CROSSWISE_TOKEN you set."
            : "Access token: in ~/.crosswise/token."),
    );
    return undefined;
  };
  if (phone) {
    const problem = openToPhone();
    // A restart from the app must not leave you with no Crosswise, so it starts without the phone.
    if (problem && !again) return fail(problem);
    if (problem) {
      log(`${problem}\nStarting without phone access.`);
      // The phone guide shows why, with a free port to pick when the one asked for is taken.
      out.CROSSWISE_PHONE_ERROR = JSON.stringify({
        message: problem,
        ...(freePort ? { port: freePort } : {}),
      });
    }
  }

  // Settings in the app ask for a restart this way; it starts again with what they saved.
  const restartFile = join(dataDir, "restart.json");
  out.CROSSWISE_RESTART_FILE = restartFile;
  serve(join(root, "apps", "server", "dist", "main.js"), out, () => {
    // The app may ask for the phone on or off with the restart, as --phone and --no-phone do.
    const asked = readSettings(restartFile);
    rmSync(restartFile, { force: true });
    const rest = argv.filter((arg) => arg !== "--phone" && arg !== "--no-phone");
    const phoneArg =
      asked.phone === true ? ["--phone"] : asked.phone === false ? ["--no-phone"] : [];
    const port =
      Number.isInteger(asked.port) && asked.port > 0 && asked.port < 65536 ? asked.port : undefined;
    return start([...rest, ...phoneArg], {
      ...deps,
      again: true,
      ...(port ? { env: { ...env, CROSSWISE_TAILSCALE_PORT: String(port) } } : {}),
    });
  });
  return undefined;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const code = start(process.argv.slice(2));
  if (code !== undefined) process.exit(code);
}
