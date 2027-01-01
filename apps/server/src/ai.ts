import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The two AIs Crosswise can use. Each reaches its model one way, or is off. */
export type AiId = "claude" | "gpt";
export type AiRoute = "subscription" | "key" | "off";

export interface AiCheck {
  ok: boolean;
  /** What was found, in one sentence. */
  detail: string;
  /** What to do when it doesn't work. */
  fix?: string;
}

export interface AiSide {
  id: AiId;
  /** How it reaches its model now. */
  route: AiRoute;
  /** What the app saved for the next start, when that differs from now. */
  next?: AiRoute;
  /** The environment setting that decides this side, so the app can't change it. */
  fixedBy?: string;
  /** The last four characters of the API key the app keeps. */
  savedKey?: string;
  /** Whether it works, checked now. Absent when it's off. */
  check?: AiCheck;
}

export interface AiView {
  sides: AiSide[];
  /** Whether Crosswise can restart itself to use a new choice: true under `pnpm start`. */
  canRestart: boolean;
}

/** A change from the app: a route for either side, and a key to keep, or null to forget it. */
export type AiChoice = Partial<Record<AiId, { route: AiRoute; key?: string | null }>>;

export class AiSetupError extends Error {}

/** Runs a program and gives its exit code and output; never throws. */
export type RunProgram = (
  program: string,
  args: readonly string[],
) => Promise<{ code: number | null; stdout: string }>;

export type FetchStatus = (url: string, headers: Record<string, string>) => Promise<number>;

export interface AiSetupOptions {
  /** Where `pnpm start` keeps its settings and the keys saved in the app. */
  dir: string;
  /** How each side reaches its model now, and the CLI for a subscription. */
  now: Record<AiId, { route: AiRoute; program?: () => string | undefined }>;
  env: NodeJS.ProcessEnv;
  canRestart: boolean;
  run?: RunProgram;
  fetchStatus?: FetchStatus;
  clock?: () => number;
}

const NAME: Record<AiId, string> = { claude: "Claude", gpt: "GPT" };
const CLI: Record<AiId, { name: string; status: string[]; login: string; get: string }> = {
  claude: {
    name: "Claude Code",
    status: ["auth", "status"],
    login: "claude auth login",
    get: "Install Claude Code from code.claude.com",
  },
  gpt: {
    name: "Codex",
    status: ["login", "status"],
    login: "codex login",
    get: "Install Codex from developers.openai.com/codex, or the ChatGPT app for Mac, which brings it",
  },
};
const API = {
  claude: {
    name: "Anthropic",
    key: "ANTHROPIC_API_KEY",
    console: "the Claude Console",
    url: (env: NodeJS.ProcessEnv) =>
      `${env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com"}/v1/models`,
    headers: (key: string) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
  },
  gpt: {
    name: "OpenAI",
    key: "OPENAI_API_KEY",
    console: "the OpenAI dashboard",
    url: (env: NodeJS.ProcessEnv) => `${env.OPENAI_BASE_URL ?? "https://api.openai.com/v1"}/models`,
    headers: (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` }),
  },
} as const;
/** The name each side's keys are kept under in keys.json. */
const KEY_NAME: Record<AiId, "anthropic" | "openai"> = { claude: "anthropic", gpt: "openai" };
/** How long a check is used again, so a page that looks twice doesn't run the CLIs twice. */
const FRESH_MS = 15_000;

const runProgram: RunProgram = (program, args) =>
  new Promise((resolve) => {
    const child = execFile(program, [...args], { timeout: 10_000 }, (error, stdout) => {
      const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
      resolve({ code, stdout: String(stdout) });
    });
    // Nothing to read, so a CLI that reads its input doesn't wait for it.
    child.stdin?.end();
  });

const fetchStatus: FetchStatus = async (url, headers) =>
  (await fetch(url, { headers, signal: AbortSignal.timeout(10_000) })).status;

function readJson(file: string): Record<string, unknown> {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

/** Kept readable by this user only, as `pnpm start` keeps its token. */
function writePrivate(file: string, value: object): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** The environment settings `pnpm start` found deciding each side, from CROSSWISE_AI_FIXED. */
function fixedSides(env: NodeJS.ProcessEnv): Partial<Record<AiId, string>> {
  const fixed: Partial<Record<AiId, string>> = {};
  for (const pair of (env.CROSSWISE_AI_FIXED ?? "").split(",")) {
    const [side, name] = pair.split("=");
    if ((side === "claude" || side === "gpt") && name) fixed[side] = name;
  }
  return fixed;
}

const isRoute = (value: unknown): value is AiRoute =>
  value === "subscription" || value === "key" || value === "off";

/** A pasted key, checked for the mistakes people make: spaces, too short, the other AI's key. */
export function checkKey(id: AiId, key: string): string {
  const value = key.trim();
  if (!/^[\x21-\x7e]{20,512}$/.test(value)) {
    throw new AiSetupError(
      "That doesn't look like an API key. Paste the whole key, with no spaces.",
    );
  }
  if (id === "claude" && value.startsWith("sk-") && !value.startsWith("sk-ant-")) {
    throw new AiSetupError("That looks like an OpenAI key. Claude needs an Anthropic key.");
  }
  if (id === "gpt" && value.startsWith("sk-ant-")) {
    throw new AiSetupError("That looks like an Anthropic key. GPT needs an OpenAI key.");
  }
  return value;
}

/**
 * Which AIs Crosswise uses and how each reaches its model, checked live: the CLI's own sign-in
 * status for a subscription, and for an API key a call that lists models, which costs nothing.
 * Changes are saved for `pnpm start`, which uses them when Crosswise starts again.
 */
export function aiSetup(options: AiSetupOptions) {
  const run = options.run ?? runProgram;
  const status = options.fetchStatus ?? fetchStatus;
  const clock = options.clock ?? Date.now;
  const startFile = join(options.dir, "start.json");
  const keysFile = join(options.dir, "keys.json");
  const fixed = fixedSides(options.env);
  let last: { at: number; value: Promise<Partial<Record<AiId, AiCheck>>> } | undefined;

  async function check(id: AiId): Promise<AiCheck | undefined> {
    const side = options.now[id];
    if (side.route === "off") return undefined;
    if (side.route === "subscription") {
      const cli = CLI[id];
      const program = side.program?.();
      if (!program) {
        return {
          ok: false,
          detail: `${cli.name} isn't installed on this computer, or isn't on the PATH.`,
          fix: `${cli.get}, then run ${cli.login} in a terminal.`,
        };
      }
      const { code, stdout } = await run(program, cli.status);
      if (code === 0) {
        const byKey = id === "claude" && /"authMethod"\s*:\s*"api_key"/.test(stdout);
        return {
          ok: true,
          detail: byKey
            ? `${cli.name} is signed in with an API key, so its use is billed to that key.`
            : `${cli.name} is signed in.`,
        };
      }
      if (code === 1) {
        return {
          ok: false,
          detail: `${cli.name} isn't signed in.`,
          fix: `Run ${cli.login} in a terminal on this computer.`,
        };
      }
      return {
        ok: false,
        detail: `Couldn't check ${cli.name}'s sign-in.`,
        fix: `Update ${cli.name}, then check again.`,
      };
    }
    const api = API[id];
    const key = options.env[api.key];
    if (!key) return { ok: true, detail: `Uses your ${api.name} sign-in.` };
    let code = 0;
    try {
      code = await status(api.url(options.env), api.headers(key));
    } catch {}
    if (code >= 200 && code < 300) {
      return { ok: true, detail: `Your ${api.name} API key works. Its use is billed to that key.` };
    }
    if (code === 401 || code === 403) {
      return {
        ok: false,
        detail: `${api.name} refused the API key.`,
        fix: `Check the key in ${api.console}, or paste a new one.`,
      };
    }
    return {
      ok: false,
      detail: `Couldn't reach ${api.name} to check the key.`,
      fix: "Check this computer's internet connection, then check again.",
    };
  }

  function saved(): Partial<Record<AiId, AiRoute>> {
    const ai = readJson(startFile).ai;
    const out: Partial<Record<AiId, AiRoute>> = {};
    if (ai && typeof ai === "object") {
      for (const id of ["claude", "gpt"] as const) {
        const route = (ai as Record<string, unknown>)[id];
        if (isRoute(route)) out[id] = route;
      }
    }
    return out;
  }

  async function view(): Promise<AiView> {
    const at = clock();
    if (!last || at - last.at >= FRESH_MS) {
      last = {
        at,
        value: Promise.all([check("claude"), check("gpt")]).then(([claude, gpt]) => ({
          ...(claude ? { claude } : {}),
          ...(gpt ? { gpt } : {}),
        })),
      };
    }
    const checks = await last.value;
    const next = saved();
    const keys = readJson(keysFile);
    const sides = (["claude", "gpt"] as const).map((id): AiSide => {
      const key = keys[KEY_NAME[id]];
      const route = options.now[id].route;
      const later = fixed[id] ? undefined : next[id];
      return {
        id,
        route,
        ...(later && later !== route ? { next: later } : {}),
        ...(fixed[id] ? { fixedBy: fixed[id] } : {}),
        ...(typeof key === "string" && key ? { savedKey: key.slice(-4) } : {}),
        ...(checks[id] ? { check: checks[id] } : {}),
      };
    });
    return { sides, canRestart: options.canRestart };
  }

  /** Saves a choice for the next start; throws AiSetupError when it can't be used as it is. */
  async function save(choice: AiChoice): Promise<AiView> {
    const next = { ...saved() };
    const keys = readJson(keysFile);
    for (const id of ["claude", "gpt"] as const) {
      const change = choice[id];
      if (change === undefined) continue;
      if (!change || typeof change !== "object" || !isRoute(change.route)) {
        throw new AiSetupError("route must be subscription, key or off");
      }
      if (change.key !== undefined && change.key !== null && typeof change.key !== "string") {
        throw new AiSetupError("key must be text");
      }
      if (fixed[id]) {
        throw new AiSetupError(
          `${fixed[id]} in the environment Crosswise starts with decides ${NAME[id]}, so change it there.`,
        );
      }
      if (change.key === null) delete keys[KEY_NAME[id]];
      else if (change.key !== undefined) keys[KEY_NAME[id]] = checkKey(id, change.key);
      if (change.route === "key" && !keys[KEY_NAME[id]]) {
        throw new AiSetupError(`Paste ${API[id].name}'s API key to use ${NAME[id]} with a key.`);
      }
      next[id] = change.route;
    }
    const after = (id: AiId) =>
      fixed[id] ? options.now[id].route : (next[id] ?? options.now[id].route);
    if (after("claude") === "off" && after("gpt") === "off") {
      throw new AiSetupError("Keep at least one AI on: Crosswise needs one to work.");
    }
    writePrivate(keysFile, keys);
    writePrivate(startFile, { ...readJson(startFile), ai: next });
    return view();
  }

  return { view, save };
}
