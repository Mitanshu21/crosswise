import type { Server } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventBus } from "@crosswise/core";
import { githubTools, REPO_PATTERN } from "@crosswise/github";
import {
  AnthropicProvider,
  ClaudeCodeProvider,
  CodexProvider,
  DEFAULT_OPENAI_MODEL,
  OpenAIProvider,
} from "@crosswise/providers";
import {
  CommandRules,
  commandPolicy,
  fileRuleStore,
  ProcessManager,
  shellTools,
  workspaceTools,
} from "@crosswise/shell";
import { aiSetup } from "./ai.js";
import {
  checkTimeZone,
  parseClockTime,
  runningBrief,
  scheduleBriefs,
  startBrief,
} from "./brief.js";
import { createHttpServer } from "./http.js";
import { Notes } from "./notes.js";
import type { TailnetAccess } from "./origin.js";
import { PgTaskStore } from "./pg-store.js";
import { phoneStatus } from "./phone.js";
import { phoneAccess } from "./phone-access.js";
import { createPreview, type Preview } from "./preview.js";
import { Projects } from "./projects.js";
import { Push } from "./push.js";
import { QueueService } from "./queue/service.js";
import { fileQueueStore } from "./queue/store.js";
import { createStaticSite } from "./static.js";
import { createDirectServer, tailnetAddress, tailnetIdentity } from "./tailnet-direct.js";
import { TaskService } from "./tasks.js";

const env = process.env;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const host = env.CROSSWISE_HOST ?? "127.0.0.1";
const port = Number(env.CROSSWISE_PORT ?? 8787);
const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
if (!loopback && !env.CROSSWISE_TOKEN) {
  fail("Set CROSSWISE_TOKEN before listening on a non-loopback address.");
}
if (!Number.isInteger(port) || port < 1 || port > 65535)
  fail("CROSSWISE_PORT must be a port number.");
const openaiModel = env.CROSSWISE_OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL;

// With only one AI, it does the work and also reviews it, in a fresh session.
const oneAi = env.CROSSWISE_ONE_AI?.trim().toLowerCase() || undefined;
if (oneAi !== undefined && oneAi !== "claude" && oneAi !== "gpt" && oneAi !== "none") {
  fail("CROSSWISE_ONE_AI takes claude, gpt or none.");
}
// With none, Crosswise still starts, so the app can set an AI up.
const useClaude = oneAi !== "gpt" && oneAi !== "none";
const useGpt = oneAi !== "claude" && oneAi !== "none";
const claudeCode = useClaude && env.CROSSWISE_CLAUDE_CODE === "1";
const codex = useGpt && env.CROSSWISE_CODEX === "1";

// Commands run on this computer, so they are only offered while nothing else can reach the server.
const projectFolders = (env.CROSSWISE_PROJECTS ?? "")
  .split(",")
  .map((folder) => folder.trim())
  .filter(Boolean);
if (env.CROSSWISE_PROJECTS !== undefined && projectFolders.length === 0) {
  fail("CROSSWISE_PROJECTS is set but names no folder: give absolute paths, comma-separated.");
}
if (projectFolders.length > 0 && !loopback) {
  fail("CROSSWISE_PROJECTS runs commands, so CROSSWISE_HOST must be 127.0.0.1, ::1 or localhost.");
}
if (projectFolders.length > 0 && env.CROSSWISE_ALLOWED_HOSTS?.trim() && !env.CROSSWISE_TOKEN) {
  fail(
    "CROSSWISE_PROJECTS runs commands, so set CROSSWISE_TOKEN when CROSSWISE_ALLOWED_HOSTS lets other names reach the server.",
  );
}
// Projects can also be added in the app, when commands can run: nothing but this computer and the
// tailnet, behind a token where other names may reach it.
const commandsOn = loopback && !(env.CROSSWISE_ALLOWED_HOSTS?.trim() && !env.CROSSWISE_TOKEN);
const canAddProjects = commandsOn && env.CROSSWISE_ADD_PROJECTS !== "0";
let processes: ProcessManager | undefined;
let rules: CommandRules | undefined;
if (projectFolders.length > 0 || canAddProjects) {
  try {
    processes = await ProcessManager.create({ projects: projectFolders });
    const rulesFile =
      env.CROSSWISE_RULES_FILE ?? join(homedir(), ".crosswise", "command-rules.json");
    rules = new CommandRules(fileRuleStore(rulesFile));
    await rules.load();
  } catch (error) {
    fail(`Could not set up commands: ${error instanceof Error ? error.message : error}`);
  }
}

let providers: ConstructorParameters<typeof TaskService>[0]["providers"];
try {
  const claude = env.CROSSWISE_ANTHROPIC_MODEL ? { model: env.CROSSWISE_ANTHROPIC_MODEL } : {};
  providers = {
    ...(useClaude
      ? { anthropic: claudeCode ? new ClaudeCodeProvider(claude) : new AnthropicProvider(claude) }
      : {}),
    ...(useGpt
      ? { openai: new (codex ? CodexProvider : OpenAIProvider)({ model: openaiModel }) }
      : {}),
  };
} catch (error) {
  fail(`Could not set up the model providers: ${error instanceof Error ? error.message : error}`);
}
for (const [provider, name] of [
  [providers.anthropic, "claude"],
  [providers.openai, "codex"],
] as const) {
  if (
    (provider instanceof ClaudeCodeProvider || provider instanceof CodexProvider) &&
    !provider.program
  ) {
    console.warn(
      `[crosswise] ${name} isn't on the PATH, so every task will fail until it is: install it and sign in, or start Crosswise with its folder on the PATH`,
    );
  }
}

let store: PgTaskStore | undefined;
if (env.CROSSWISE_DATABASE_URL) {
  try {
    store = await PgTaskStore.open(env.CROSSWISE_DATABASE_URL);
  } catch (error) {
    fail(`Could not open the database: ${error instanceof Error ? error.message : error}`);
  }
}

const githubRepos = (env.CROSSWISE_GITHUB_REPOS ?? "")
  .split(",")
  .map((r) => r.trim())
  .filter(Boolean);
if (env.CROSSWISE_GITHUB_REPOS !== undefined) {
  // Set but empty or malformed would quietly mean every repository; refuse instead.
  const bad = githubRepos.filter((r) => !REPO_PATTERN.test(r));
  if (githubRepos.length === 0 || bad.length > 0) {
    fail(
      `CROSSWISE_GITHUB_REPOS must list repositories as owner/name${bad.length ? `, not ${bad.join(", ")}` : ""}.`,
    );
  }
  if (!env.CROSSWISE_GITHUB_TOKEN) {
    fail("CROSSWISE_GITHUB_REPOS is set, but CROSSWISE_GITHUB_TOKEN isn't.");
  }
}
const github = env.CROSSWISE_GITHUB_TOKEN
  ? githubTools({ token: env.CROSSWISE_GITHUB_TOKEN, repos: githubRepos })
  : [];
const tools = [...github, ...(processes ? shellTools(processes) : [])];

const notes = new Notes(store ? { store } : {});
try {
  await notes.load();
} catch (error) {
  fail(`Could not load your notes: ${error instanceof Error ? error.message : error}`);
}

const briefAt = env.CROSSWISE_BRIEF_AT?.trim();
const briefTime = briefAt === undefined ? undefined : parseClockTime(briefAt);
if (briefAt !== undefined && !briefTime)
  fail("CROSSWISE_BRIEF_AT must be a 24-hour time such as 08:30.");
if (briefTime && github.length === 0) {
  fail(
    "The morning brief reads GitHub: set CROSSWISE_GITHUB_TOKEN too, or unset CROSSWISE_BRIEF_AT.",
  );
}
const timeZone = env.CROSSWISE_TIMEZONE ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
try {
  checkTimeZone(timeZone);
} catch {
  fail(`CROSSWISE_TIMEZONE must be a time zone name such as Asia/Kolkata, not ${timeZone}.`);
}

const ai = aiSetup({
  dir: join(homedir(), ".crosswise"),
  env,
  canRestart: env.CROSSWISE_RESTART === "1",
  now: {
    claude: !useClaude
      ? { route: "off" }
      : claudeCode
        ? {
            route: "subscription",
            program: () => (providers.anthropic as ClaudeCodeProvider).program,
          }
        : { route: "key" },
    gpt: !useGpt
      ? { route: "off" }
      : codex
        ? { route: "subscription", program: () => (providers.openai as CodexProvider).program }
        : { route: "key" },
  },
});

let push: Push | undefined;
try {
  push = await Push.open({
    file: env.CROSSWISE_PUSH_FILE ?? join(homedir(), ".crosswise", "notifications.json"),
  });
} catch (error) {
  console.warn(
    `[crosswise] notifications are off: ${error instanceof Error ? error.message : error}`,
  );
}

const bus = new EventBus({ capacity: 4096 });
let http: ReturnType<typeof createHttpServer> | undefined;
const tasks = new TaskService({
  bus,
  providers,
  onChange: (change) => {
    http?.broadcast(change);
    if (change.kind === "task") push?.observe(change);
  },
  tools,
  notes: () => notes.get().text,
  projectTools: workspaceTools,
  sameAiFor: (folder) => queue?.reviewsItself(folder) ?? false,
  ...(processes && rules ? { policy: commandPolicy(processes, rules) } : {}),
  ...(store ? { store } : {}),
});
try {
  const restored = await tasks.restore();
  if (store) console.log(`Loaded ${restored} task${restored === 1 ? "" : "s"} from the database`);
} catch (error) {
  fail(`Could not load tasks: ${error instanceof Error ? error.message : error}`);
}
// The task queue: coding agents edit in folders of their own, held to those folders. It needs the
// project folders and at least one agent signed in on this machine; the other vendor reviews.
let queue: QueueService | undefined;
const agents = {
  ...(claudeCode ? { anthropic: providers.anthropic as ClaudeCodeProvider } : {}),
  ...(codex ? { openai: providers.openai as CodexProvider } : {}),
};
if (env.CROSSWISE_QUEUE !== "0" && processes && rules && (claudeCode || codex)) {
  const limit = (name: string) => {
    const value = env[name];
    if (value === undefined) return undefined;
    const number = Number(value.replaceAll("_", ""));
    if (!Number.isInteger(number) || number < 1) fail(`${name} must be a whole number of tokens.`);
    return number;
  };
  const count = (name: string) => {
    const value = env[name];
    if (value === undefined) return undefined;
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) fail(`${name} must be a number, 0 or more.`);
    return number;
  };
  const minFreeGb = count("CROSSWISE_MIN_FREE_GB");
  const keepDays = count("CROSSWISE_KEEP_FOLDERS_DAYS");
  const taskTokens = limit("CROSSWISE_QUEUE_TASK_TOKENS");
  const runTokens = limit("CROSSWISE_QUEUE_RUN_TOKENS");
  const home = join(homedir(), ".crosswise");
  try {
    queue = new QueueService({
      agents,
      reviewers: providers,
      processes,
      rules,
      bus,
      worktrees: env.CROSSWISE_WORKTREES ?? join(home, "worktrees"),
      store: fileQueueStore(env.CROSSWISE_QUEUE_FILE ?? join(home, "queue.json")),
      notes: () => notes.get().text,
      limits: {
        ...(taskTokens ? { taskTokens } : {}),
        ...(runTokens ? { runTokens } : {}),
      },
      ...(minFreeGb !== undefined ? { minFreeBytes: minFreeGb * 1024 ** 3 } : {}),
      ...(keepDays !== undefined ? { keepDays } : {}),
      onChange: (view) => {
        http?.broadcast({ kind: "queue", queue: view });
        push?.observe({ kind: "queue", queue: view });
      },
    });
    await queue.restore();
  } catch (error) {
    fail(`Could not set up the task queue: ${error instanceof Error ? error.message : error}`);
  }
}

// After the queue has loaded, so tasks of added projects come back with them.
let projects: Projects | undefined;
if (processes && rules) {
  const home = join(homedir(), ".crosswise");
  try {
    projects = await Projects.open({
      processes,
      rules,
      ...(queue ? { queue } : {}),
      startup: [...processes.projects],
      file: env.CROSSWISE_PROJECTS_FILE ?? join(home, "projects.json"),
      home: homedir(),
      canAdd: canAddProjects,
      reserved: [home, env.CROSSWISE_WORKTREES ?? join(home, "worktrees")],
      onChange: (list) => http?.broadcast({ kind: "projects", projects: list }),
    });
  } catch (error) {
    fail(`Could not load the projects: ${error instanceof Error ? error.message : error}`);
  }
}

/** Host names in the form `URL.hostname` gives: lowercase, IPv6 in brackets. */
const toHostname = (name: string) =>
  new URL(`http://${name.includes(":") && !name.startsWith("[") ? `[${name}]` : name}`).hostname;
// Phone and other devices reach Crosswise through `tailscale serve`, which only the tailnet sees.
const tailnetHosts = (env.CROSSWISE_TAILSCALE ?? "")
  .split(",")
  .map((name) => name.trim().toLowerCase())
  .filter(Boolean);
const tailnetPort = Number(env.CROSSWISE_TAILSCALE_PORT ?? 443);
const tailnetPreviewPort = Number(env.CROSSWISE_TAILSCALE_PREVIEW_PORT ?? 8443);
if (tailnetHosts.length > 0) {
  if (!tailnetHosts.every((name) => /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/.test(name))) {
    fail("CROSSWISE_TAILSCALE takes this machine's Tailscale name, like mac.tail1234.ts.net.");
  }
  if (!env.CROSSWISE_TOKEN) {
    fail("Set CROSSWISE_TOKEN before opening Crosswise to your tailnet with CROSSWISE_TAILSCALE.");
  }
  if (host !== "127.0.0.1") fail("With CROSSWISE_TAILSCALE, set CROSSWISE_HOST to 127.0.0.1.");
  if (!(env.CROSSWISE_TAILSCALE_USERS ?? "").split(",").some((login) => login.trim())) {
    fail(
      "Set CROSSWISE_TAILSCALE_USERS to the Tailscale logins that may use Crosswise, like you@example.com.",
    );
  }
  const badPort = (n: number) => !Number.isInteger(n) || n < 1 || n > 65535;
  if (badPort(tailnetPort) || badPort(tailnetPreviewPort) || tailnetPort === tailnetPreviewPort) {
    fail(
      "CROSSWISE_TAILSCALE_PORT (the app, 443 by default) and CROSSWISE_TAILSCALE_PREVIEW_PORT (8443) must be two different port numbers.",
    );
  }
} else if (
  env.CROSSWISE_TAILSCALE_USERS ||
  env.CROSSWISE_TAILSCALE_PORT ||
  env.CROSSWISE_TAILSCALE_PREVIEW_PORT ||
  env.CROSSWISE_TAILSCALE_IP
) {
  console.warn(
    "[crosswise] CROSSWISE_TAILSCALE isn't set, so the other Tailscale settings do nothing",
  );
}
// For a device that can't look up that name, Crosswise also answers on its Tailscale address.
let tailnetIp: string | undefined;
if (tailnetHosts.length > 0 && env.CROSSWISE_TAILSCALE_IP !== "0") {
  try {
    tailnetIp = await tailnetAddress(new Set(tailnetHosts));
  } catch (error) {
    console.warn(
      `[crosswise] no fallback link by Tailscale address: ${error instanceof Error ? error.message : error}`,
    );
  }
}
/** The app's address through `tailscale serve`, with the port unless it's the usual one. */
const tailnetUrl = tailnetHosts.length
  ? new URL(`https://${tailnetHosts[0]}:${tailnetPort}/`).href
  : undefined;
const tailnet = tailnetHosts.length
  ? {
      hosts: new Set([...tailnetHosts, ...(tailnetIp ? [tailnetIp] : [])]),
      users: new Set(
        (env.CROSSWISE_TAILSCALE_USERS ?? "")
          .split(",")
          .map((login) => login.trim().toLowerCase())
          .filter(Boolean),
      ),
    }
  : undefined;
let allowedHostnames: string[];
try {
  allowedHostnames = [
    "127.0.0.1",
    "localhost",
    "[::1]",
    ...(loopback ? [] : [host]),
    ...(env.CROSSWISE_ALLOWED_HOSTS ?? "").split(","),
    ...tailnetHosts,
    ...(tailnetIp ? [tailnetIp] : []),
  ]
    .map((name) => name.trim())
    .filter(Boolean)
    .map(toHostname);
} catch {
  fail("CROSSWISE_HOST and CROSSWISE_ALLOWED_HOSTS must be host names or IP addresses.");
}
const webDir = env.CROSSWISE_WEB_DIR ?? fileURLToPath(new URL("../../web/dist", import.meta.url));
// Dev servers that agents start are shown on a port of their own, so they are another origin.
const previewPort = Number(env.CROSSWISE_PREVIEW_PORT ?? port + 1);
if (
  processes &&
  (!Number.isInteger(previewPort) || previewPort < 1 || previewPort > 65535 || previewPort === port)
) {
  fail(
    "The preview needs a port of its own: set CROSSWISE_PREVIEW_PORT (by default CROSSWISE_PORT + 1) to a free port.",
  );
}
// The app frames the preview: this host on the preview port, or through Tailscale on its own port.
const frames = processes
  ? [
      ...allowedHostnames
        // Browsers take no IPv6 address in a content security policy, and warn about one.
        .filter((name) => !tailnetHosts.includes(name) && !name.startsWith("["))
        .map((name) => `http://${name}:${previewPort}`),
      ...tailnetHosts.map((name) => `https://${name}:${tailnetPreviewPort}`),
    ]
  : [];
const site = createStaticSite(webDir, {
  frames,
  // On the fallback link, the page checks whether this browser can open the normal one.
  ...(tailnetUrl && tailnetIp ? { connect: [new URL(tailnetUrl).origin] } : {}),
});
if (!site && env.CROSSWISE_WEB_DIR)
  fail(`CROSSWISE_WEB_DIR has no built app (index.html) at ${webDir}.`);
let preview: Preview | undefined;
if (processes) {
  preview = createPreview({
    processes,
    allowedHostnames,
    reservedPorts: [port, previewPort],
    ...(tailnet ? { tailnet } : {}),
    ...(env.CROSSWISE_TOKEN ? { token: env.CROSSWISE_TOKEN } : {}),
  });
  const server = preview.server;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(previewPort, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    const reason = `Could not listen on ${host}:${previewPort} for the preview (set CROSSWISE_PREVIEW_PORT to another port): ${error instanceof Error ? error.message : error}`;
    // Asked for, it must work. Otherwise Crosswise starts as it did before projects could be
    // added in the app, without the preview.
    if (projectFolders.length > 0 || env.CROSSWISE_PREVIEW_PORT !== undefined) fail(reason);
    console.warn(`${reason}. Starting without the preview.`);
    preview = undefined;
  }
}
http = createHttpServer({
  bus,
  tasks,
  allowedHostnames,
  notes,
  phone: phoneStatus({
    port,
    token: Boolean(env.CROSSWISE_TOKEN),
    ...(tailnetUrl && tailnetHosts[0]
      ? {
          tailnet: {
            name: tailnetHosts[0],
            port: tailnetPort,
            url: tailnetUrl,
            ...(tailnetIp ? { ip: tailnetIp } : {}),
          },
        }
      : {}),
  }),
  features: {
    github: github.length > 0,
    models: tasks.models(),
    ...(queue ? { queue: true } : {}),
    ...(push ? { push: true } : {}),
    ...(processes ? { projects: processes.projects } : {}),
    ...(preview
      ? {
          preview: {
            port: previewPort,
            reserved: [port, previewPort],
            ...(tailnet ? { tailnet: { hosts: tailnetHosts, port: tailnetPreviewPort } } : {}),
          },
        }
      : {}),
    brief: briefTime && briefAt ? { at: briefAt, timeZone } : null,
    ...(tailnetUrl
      ? { tailnet: { url: tailnetUrl, ...(tailnetIp ? { ip: tailnetIp } : {}) } }
      : {}),
  },
  ...(github.length > 0
    ? { startBrief: () => startBrief(tasks), briefRunning: () => runningBrief(tasks) }
    : {}),
  ...(site ? { site } : {}),
  ...(rules ? { rules } : {}),
  ...(processes ? { processes } : {}),
  ...(preview ? { preview } : {}),
  ...(tailnet ? { tailnet } : {}),
  ...(queue ? { queue } : {}),
  ...(projects ? { projects } : {}),
  ...(push ? { push } : {}),
  ...(env.CROSSWISE_TOKEN ? { token: env.CROSSWISE_TOKEN } : {}),
  ai,
  ...(env.CROSSWISE_RESTART === "1" ? { restart: () => void shutdown("restart", RESTART) } : {}),
  ...(env.CROSSWISE_RESTART_FILE
    ? {
        phoneAccess: phoneAccess({
          restartFile: env.CROSSWISE_RESTART_FILE,
          tokenFile: join(homedir(), ".crosswise", "token"),
          hasToken: Boolean(env.CROSSWISE_TOKEN),
          ...(env.CROSSWISE_PHONE_ERROR ? { error: env.CROSSWISE_PHONE_ERROR } : {}),
        }),
      }
    : {}),
});
http.server.on("error", (error) =>
  fail(`Could not listen on ${host}:${port}: ${error instanceof Error ? error.message : error}`),
);
let briefs: { stop(): void } | undefined;
const direct: Server[] = [];
/** Opens the fallback link; Crosswise goes on without it when the address can't be used. */
async function openDirect(address: string, access: TailnetAccess): Promise<void> {
  const identify = tailnetIdentity();
  const targets: Array<[Server | undefined, number]> = [
    [http?.server, port],
    [preview?.server, previewPort],
  ];
  try {
    for (const [target, at] of targets) {
      if (!target) continue;
      const server = createDirectServer(target, { address, port: at, access, identify });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        // This address only, never every one: nothing outside the tailnet is offered it.
        server.listen(at, address, resolve);
      });
      server.on("error", (error) => console.error("[crosswise] fallback link:", error));
      direct.push(server);
    }
    console.log(
      `If a device can't open that link, use http://${address}:${port}/ with Tailscale on (see "If your phone can't open the link" in the README)`,
    );
  } catch (error) {
    for (const server of direct.splice(0)) server.close();
    console.warn(
      `[crosswise] no fallback link by Tailscale address: ${error instanceof Error ? error.message : error}`,
    );
  }
}
http.server.listen(port, host, () => {
  const where = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  const app = site
    ? `Crosswise on ${where}`
    : `Crosswise API on ${where} (no web app: run pnpm build to serve it here)`;
  const githubNote = github.length
    ? `; GitHub tools on${githubRepos.length ? ` for ${githubRepos.join(", ")}` : ""}`
    : "";
  const commandsNote = !processes
    ? ""
    : processes.projects.length
      ? `; commands in ${processes.projects.join(", ")}`
      : "; add project folders in the app";
  const queueNote = queue ? "; task queue on" : "";
  console.log(app + githubNote + commandsNote + queueNote);
  if (oneAi === "none") {
    console.log(`No AI is set up yet: open ${where}/#/settings to pick Claude, GPT or both.`);
  } else if (oneAi) {
    const name = oneAi === "claude" ? "Claude" : "GPT";
    console.log(
      `Only ${name} is set up, so ${name} reviews its own work in a fresh session: a same-AI review, which catches less than a second AI.`,
    );
  }
  if (tailnetHosts.length) {
    // Serve, never Funnel: only devices on the tailnet can reach these. `pnpm start --phone` has
    // already run the commands.
    console.log(
      env.CROSSWISE_SERVE_SET === "1"
        ? `Tailscale: open ${tailnetUrl} on your devices`
        : [
            `Tailscale: open ${tailnetUrl} on your devices once this has run here:`,
            `  tailscale serve --bg --https=${tailnetPort} http://127.0.0.1:${port}`,
            ...(preview
              ? [
                  `  tailscale serve --bg --https=${tailnetPreviewPort} http://127.0.0.1:${previewPort}`,
                ]
              : []),
          ].join("\n"),
    );
    if (tailnetIp && tailnet) void openDirect(tailnetIp, tailnet);
  }
  if (briefTime) {
    const schedule = scheduleBriefs({ tasks, time: briefTime, timeZone });
    briefs = schedule;
    console.log(
      `Morning brief at ${briefAt} ${timeZone}; next ${new Date(schedule.next()).toISOString()}`,
    );
  }
});

/** Stops taking requests and writes every change before exiting. */
let stopping = false;
/** The exit code that asks `pnpm start` to run Crosswise again; scripts/start.mjs has the same. */
const RESTART = 75;
async function shutdown(signal: string, code = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`Stopping (${signal})`);
  briefs?.stop();
  // The running task goes back in line with its folder, to start again next time.
  await Promise.race([
    queue?.close().catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 5000).unref()),
  ]);
  http?.server.close();
  preview?.server.close();
  preview?.server.closeAllConnections();
  for (const server of direct) server.close();
  // A command that ignores even SIGKILL's wait for its output must not keep the server up.
  await Promise.race([
    processes?.stopAll().catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 5000).unref()),
  ]);
  http?.server.closeAllConnections();
  for (const server of direct) server.closeAllConnections();
  const flushed = await Promise.race([
    tasks.flush().then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 5000).unref()),
  ]);
  if (!flushed) console.error("[crosswise] stopped before every change reached the database");
  await store?.close().catch(() => {});
  process.exit(code);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
