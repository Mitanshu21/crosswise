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
  checkTimeZone,
  parseClockTime,
  runningBrief,
  scheduleBriefs,
  startBrief,
} from "./brief.js";
import { createHttpServer } from "./http.js";
import { Notes } from "./notes.js";
import { PgTaskStore } from "./pg-store.js";
import { createStaticSite } from "./static.js";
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

const claudeCode = env.CROSSWISE_CLAUDE_CODE === "1";
const codex = env.CROSSWISE_CODEX === "1";
if ((claudeCode || codex) && env.CROSSWISE_GITHUB_TOKEN) {
  fail(
    "CROSSWISE_CLAUDE_CODE and CROSSWISE_CODEX can't use the GitHub tools: unset them or CROSSWISE_GITHUB_TOKEN.",
  );
}

let providers: ConstructorParameters<typeof TaskService>[0]["providers"];
try {
  const claude = env.CROSSWISE_ANTHROPIC_MODEL ? { model: env.CROSSWISE_ANTHROPIC_MODEL } : {};
  providers = {
    anthropic: claudeCode ? new ClaudeCodeProvider(claude) : new AnthropicProvider(claude),
    openai: new (codex ? CodexProvider : OpenAIProvider)({ model: openaiModel }),
  };
} catch (error) {
  fail(`Could not set up the model providers: ${error instanceof Error ? error.message : error}`);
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
const tools = env.CROSSWISE_GITHUB_TOKEN
  ? githubTools({ token: env.CROSSWISE_GITHUB_TOKEN, repos: githubRepos })
  : [];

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
if (briefTime && tools.length === 0) {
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

const bus = new EventBus({ capacity: 4096 });
let http: ReturnType<typeof createHttpServer> | undefined;
const tasks = new TaskService({
  bus,
  providers,
  onChange: (change) => http?.broadcast(change),
  tools,
  notes: () => notes.get().text,
  ...(store ? { store } : {}),
});
try {
  const restored = await tasks.restore();
  if (store) console.log(`Loaded ${restored} task${restored === 1 ? "" : "s"} from the database`);
} catch (error) {
  fail(`Could not load tasks: ${error instanceof Error ? error.message : error}`);
}
/** Host names in the form `URL.hostname` gives: lowercase, IPv6 in brackets. */
const toHostname = (name: string) =>
  new URL(`http://${name.includes(":") && !name.startsWith("[") ? `[${name}]` : name}`).hostname;
let allowedHostnames: string[];
try {
  allowedHostnames = [
    "127.0.0.1",
    "localhost",
    "[::1]",
    ...(loopback ? [] : [host]),
    ...(env.CROSSWISE_ALLOWED_HOSTS ?? "").split(","),
  ]
    .map((name) => name.trim())
    .filter(Boolean)
    .map(toHostname);
} catch {
  fail("CROSSWISE_HOST and CROSSWISE_ALLOWED_HOSTS must be host names or IP addresses.");
}
const webDir = env.CROSSWISE_WEB_DIR ?? fileURLToPath(new URL("../../web/dist", import.meta.url));
const site = createStaticSite(webDir);
if (!site && env.CROSSWISE_WEB_DIR)
  fail(`CROSSWISE_WEB_DIR has no built app (index.html) at ${webDir}.`);
http = createHttpServer({
  bus,
  tasks,
  allowedHostnames,
  notes,
  features: {
    github: tools.length > 0,
    brief: briefTime && briefAt ? { at: briefAt, timeZone } : null,
  },
  ...(tools.length > 0
    ? { startBrief: () => startBrief(tasks), briefRunning: () => runningBrief(tasks) }
    : {}),
  ...(site ? { site } : {}),
  ...(env.CROSSWISE_TOKEN ? { token: env.CROSSWISE_TOKEN } : {}),
});
http.server.on("error", (error) =>
  fail(`Could not listen on ${host}:${port}: ${error instanceof Error ? error.message : error}`),
);
let briefs: { stop(): void } | undefined;
http.server.listen(port, host, () => {
  const where = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  const app = site
    ? `Crosswise on ${where}`
    : `Crosswise API on ${where} (no web app: run pnpm build to serve it here)`;
  const github = tools.length
    ? `; GitHub tools on${githubRepos.length ? ` for ${githubRepos.join(", ")}` : ""}`
    : "";
  console.log(app + github);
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
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`Stopping (${signal})`);
  briefs?.stop();
  http?.server.close();
  http?.server.closeAllConnections();
  const flushed = await Promise.race([
    tasks.flush().then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 5000).unref()),
  ]);
  if (!flushed) console.error("[crosswise] stopped before every change reached the database");
  await store?.close().catch(() => {});
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
