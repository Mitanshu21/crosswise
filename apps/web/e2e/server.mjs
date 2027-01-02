// A stand-in Crosswise for the browser tests: it serves the built app and answers the API with
// fixed data, so no model is ever called. It records each call for the tests to check, and
// sends new chats and queue changes down the live stream the way the real server does.
import { createECDH, createHash } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
// The real server's own step for a queue file saved by an older version, so the tests see what
// an upgraded server shows.
import { stopFromNote } from "../../server/dist/queue/service.js";

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const port = Number(process.env.PORT ?? 4173);
const shop = "/home/mit/shop";
/** The key browsers subscribe with, a real P-256 public key as the real server has. */
const pushKey = (() => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return ecdh.getPublicKey("base64url");
})();

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

const task = (patch) => ({
  id: "t1",
  ask: "Summarize my open PRs",
  status: "done",
  doer: "anthropic",
  reviewer: "openai",
  result: "You have 2 open PRs.",
  verdicts: [{ verdict: "pass", issues: [], confidence: 0.9 }],
  usage: { inputTokens: 10, outputTokens: 5 },
  createdAt: 1,
  updatedAt: 1,
  ...patch,
});
const item = (patch) => ({
  project: shop,
  status: "queued",
  doer: "anthropic",
  reviewer: "openai",
  sensitive: [],
  attempts: [],
  usage: { inputTokens: 0, outputTokens: 0 },
  createdAt: 1,
  updatedAt: 1,
  ...patch,
});

const CHECKS = {
  claude: {
    subscription: { ok: true, detail: "Claude Code is signed in." },
    key: { ok: true, detail: "Your Anthropic API key works. Its use is billed to that key." },
  },
  gpt: {
    subscription: { ok: true, detail: "Codex is signed in." },
    key: { ok: true, detail: "Your OpenAI API key works. Its use is billed to that key." },
  },
};
const side = (id, route) => ({
  id,
  route,
  ...(route === "off" ? {} : { check: CHECKS[id][route] }),
});

function fresh() {
  const state = {
    calls: [],
    approvals: [],
    /** Commands allowed for good, as the real server keeps them. */
    rules: [],
    /** Until this time the server is down, as during a restart. */
    downUntil: 0,
    phoneShared: true,
    /** Devices that get notifications. */
    pushDevices: [],
    ai: { canRestart: true, sides: [side("claude", "subscription"), side("gpt", "subscription")] },
    tasks: [
      task({}),
      task({
        id: "t2",
        ask: "Where is checkout?",
        result: "Checkout is in src/checkout.ts.",
        project: shop,
        verdicts: [],
        noReview: true,
      }),
    ],
    projects: [{ folder: shop, name: "shop", source: "app", addedAt: 1 }],
    queue: {
      items: [
        item({
          id: "w1",
          ask: "Add a dark mode toggle",
          status: "blocked",
          note: "31 files in shop aren't committed.",
          wait: {
            kind: "uncommitted",
            count: 31,
            files: Array.from({ length: 20 }, (_, i) => `src/file${i}.ts`),
            changing: true,
          },
          updatedAt: 3,
        }),
        item({
          id: "n1",
          ask: "Tidy the header",
          status: "parked",
          stop: "no-changes",
          note: "The agent made no changes. Its summary says why.",
          updatedAt: 2,
        }),
        // A question queued before questions were answered in place, as an older server saved
        // it: parked, with no stop kind.
        item({
          id: "o1",
          ask: "what tech stack this app uses",
          status: "parked",
          note: "The agent made no changes. Its summary says why.",
          attempts: [
            {
              summary: "It's React 19 with Vite on the front, and a Node 22 server.",
              refused: [],
              declined: [],
            },
          ],
          updatedAt: 1,
        }),
      ],
      settings: {},
      paused: false,
      runTokens: 0,
      projects: [shop],
      doers: ["anthropic", "openai"],
      limits: { taskTokens: 5_000_000, runTokens: 30_000_000 },
      atOnce: 3,
      maxAtOnce: 5,
    },
  };
  for (const saved of state.queue.items) stopFromNote(saved);
  return state;
}

let state = fresh();
const streams = new Set();
const send = (event, data) => {
  for (const res of streams) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

async function body(req) {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : undefined;
}

function api(req, res, url, data) {
  const path = url.pathname.slice(4);
  const method = req.method;
  if (path === "/health") {
    return json(res, 200, {
      ok: true,
      features: {
        github: false,
        models: state.ai.sides
          .filter((s) => s.route !== "off")
          .map((s) => (s.id === "claude" ? "anthropic" : "openai")),
        brief: null,
        queue: true,
        push: true,
        addProjects: true,
        projects: [shop],
      },
    });
  }
  if (path === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        tasks: state.tasks,
        approvals: state.approvals,
        processes: [],
        queue: state.queue,
        projects: state.projects,
      })}\n\n`,
    );
    streams.add(res);
    req.on("close", () => streams.delete(res));
    return;
  }
  if (path === "/tasks" && method === "POST") {
    const created = task({
      id: `c${state.tasks.length}`,
      ask: data.ask,
      status: "working",
      result: undefined,
      verdicts: [],
      ...(data.project ? { project: data.project } : {}),
      ...(data.review === "auto" || data.review === "none" ? { noReview: true } : {}),
    });
    state.tasks.unshift(created);
    send("task", { kind: "task", task: created });
    return json(res, 201, created);
  }
  const cancel = /^\/tasks\/([^/]+)\/cancel$/.exec(path);
  if (cancel && method === "POST") {
    const found = state.tasks.find((t) => t.id === cancel[1]);
    if (!found) return json(res, 404, { error: "No such task" });
    found.status = "cancelled";
    found.updatedAt = Date.now();
    send("task", { kind: "task", task: found });
    return json(res, 200, { ok: true });
  }
  const check = /^\/tasks\/([^/]+)\/check$/.exec(path);
  if (check && method === "POST") {
    const found = state.tasks.find((t) => t.id === check[1]);
    if (!found?.noReview) return json(res, 409, { error: "Only an unreviewed answer" });
    delete found.noReview;
    found.verdicts = [{ verdict: "pass", issues: [], confidence: 0.85 }];
    found.usage = { inputTokens: 900, outputTokens: 60 };
    send("task", { kind: "task", task: found });
    return json(res, 202, { ok: true });
  }
  if (path === "/queue" && method === "POST") {
    const added = item({
      id: `q${state.queue.items.length}`,
      ask: data.ask,
      ...(data.doer ? { doer: data.doer } : {}),
      ...((data.review ?? state.queue.settings[data.project]?.review) === "none"
        ? { noReview: true }
        : {}),
    });
    state.queue.items.push(added);
    send("queue", { kind: "queue", queue: state.queue });
    return json(res, 201, added);
  }
  if (path === "/queue/at-once" && method === "PUT") {
    if (!Number.isInteger(data.count) || data.count < 1 || data.count > 5) {
      return json(res, 400, { error: "Pick from 1 to 5 tasks at once" });
    }
    state.queue.atOnce = data.count;
    send("queue", { kind: "queue", queue: state.queue });
    return json(res, 200, { atOnce: data.count });
  }
  if (path === "/queue/settings" && method === "PUT") {
    const { project, ...settings } = data;
    state.queue.settings[project] = settings;
    send("queue", { kind: "queue", queue: state.queue });
    return json(res, 200, settings);
  }
  const one = /^\/queue\/([^/]+)$/.exec(path);
  // Rewrites a task that hasn't started, as the real queue does.
  if (one && method === "PUT") {
    const found = state.queue.items.find((i) => i.id === one[1]);
    if (!found) return json(res, 404, { error: "No such task" });
    if (found.status !== "queued" || found.folder) {
      return json(res, 409, { error: "It has started, so add what changed instead of editing it" });
    }
    found.ask = data.ask.trim();
    send("queue", { kind: "queue", queue: state.queue });
    return json(res, 200, found);
  }
  if (one && method === "DELETE") {
    const before = state.queue.items.length;
    state.queue.items = state.queue.items.filter((i) => i.id !== one[1]);
    if (state.queue.items.length === before) return json(res, 404, { error: "No such task" });
    send("queue", { kind: "queue", queue: state.queue });
    return json(res, 200, { ok: true });
  }
  const action = /^\/queue\/([^/]+)\/([a-z-]+)$/.exec(path);
  if (action && method === "POST") {
    const found = state.queue.items.find((i) => i.id === action[1]);
    if (!found) return json(res, 404, { error: "No such task" });
    // Adds instructions; a finished task goes back in line, as the real queue does.
    if (action[2] === "more") {
      const text = data.text.trim();
      found.more = [...(found.more ?? []), { text, at: Date.now() }];
      if (["ready", "parked", "cancelled"].includes(found.status)) found.status = "queued";
      send("queue", { kind: "queue", queue: state.queue });
      return json(res, 200, found);
    }
    if (action[2] === "from-last-commit" || action[2] === "retry") {
      Object.assign(found, { status: "queued", fromLastCommit: action[2] === "from-last-commit" });
      delete found.wait;
      delete found.stop;
      delete found.note;
      send("queue", { kind: "queue", queue: state.queue });
    }
    return json(res, 200, { ok: true });
  }
  if (path === "/projects/git") {
    return json(res, 200, [
      { folder: shop, branch: "main", uncommitted: 31, unpushed: 0, origin: true },
    ]);
  }
  if (path === "/queue/git") return json(res, 200, { projects: [], items: {} });
  if (path === "/phone/access" && method === "POST") {
    json(res, 202, { restarting: true, ...(data?.on ? { token: "e2e-token" } : {}) });
    state.downUntil = Date.now() + 1500;
    for (const stream of streams) stream.end();
    streams.clear();
    state.phoneShared = data?.on === true;
    return;
  }
  if (path === "/phone") {
    const on = state.phoneShared;
    return json(res, 200, {
      checks: [
        { step: "tailscale", ok: true },
        { step: "shared", ok: on },
        { step: "serve", ok: on, ...(on ? {} : { problem: "off" }), port: 443 },
        { step: "token", ok: on },
      ],
      access: { button: true },
      name: "mac.tail1234.ts.net",
      url: "https://mac.tail1234.ts.net/",
      fallback: "http://100.101.102.103:8787/",
      phones: [{ name: "pixel-7", os: "android", online: false }],
    });
  }
  if (path === "/ai" && method === "GET") return json(res, 200, { ...state.ai, here: true });
  if (path === "/ai" && method === "PUT") {
    const after = state.ai.sides.map((s) => data?.[s.id]?.route ?? s.next ?? s.route);
    if (after.every((route) => route === "off")) {
      return json(res, 400, { error: "Keep at least one AI on: Crosswise needs one to work." });
    }
    for (const s of state.ai.sides) {
      const change = data?.[s.id];
      if (!change) continue;
      if (change.key) s.savedKey = change.key.slice(-4);
      if (change.route === "key" && !s.savedKey) {
        return json(res, 400, { error: "Paste OpenAI's API key to use GPT with a key." });
      }
      if (change.route === s.route) delete s.next;
      else s.next = change.route;
    }
    return json(res, 200, { ...state.ai, here: true });
  }
  if (path === "/restart" && method === "POST") {
    json(res, 202, { restarting: true });
    // Down for a moment, then back with what was saved. Open streams end, as a real restart's do.
    state.downUntil = Date.now() + 1500;
    for (const stream of streams) stream.end();
    streams.clear();
    state.ai.sides = state.ai.sides.map((s) => {
      const next = side(s.id, s.next ?? s.route);
      return s.savedKey ? { ...next, savedKey: s.savedKey } : next;
    });
    return;
  }
  if (path === "/push" && method === "GET") {
    return json(res, 200, { key: pushKey, devices: state.pushDevices });
  }
  if (path === "/push/presence" && method === "POST") return json(res, 200, { ok: true });
  if (path === "/push/devices" && method === "PUT") {
    const id = createHash("sha256").update(data.subscription.endpoint).digest("hex").slice(0, 16);
    const found = state.pushDevices.find((d) => d.id === id);
    const device = {
      id,
      name: data.name,
      kinds: data.kinds,
      addedAt: found?.addedAt ?? Date.now(),
    };
    state.pushDevices = [...state.pushDevices.filter((d) => d.id !== id), device];
    return json(res, 200, device);
  }
  const pushDevice = /^\/push\/devices\/([^/]+)(\/test)?$/.exec(path);
  if (pushDevice) {
    const device = state.pushDevices.find((d) => d.id === pushDevice[1]);
    if (!device) return json(res, 404, { error: "That device no longer gets notifications" });
    if (method === "DELETE") {
      state.pushDevices = state.pushDevices.filter((d) => d !== device);
      return json(res, 200, { ok: true });
    }
    if (method === "POST" && pushDevice[2]) return json(res, 200, device);
  }
  if (path.startsWith("/projects/changes")) return json(res, 200, { files: [], more: false });
  if (path === "/notes") return json(res, 200, { text: "", updatedAt: 0 });
  const approval = /^\/approvals\/([^/]+)$/.exec(path);
  if (approval && method === "POST") {
    const found = state.approvals.find((a) => a.id === approval[1]);
    if (!found) return json(res, 404, { error: "No such approval" });
    if (data.approved && data.remember) {
      const how = data.remember === true ? {} : data.remember;
      state.rules.push({
        id: `r${state.rules.length + 1}`,
        tool: found.tool,
        cwd: how.everywhere ? "*" : found.standing.project,
        command: how.pattern ? found.standing.pattern : found.input.command,
        ...(how.pattern ? { pattern: true } : {}),
        createdAt: Date.now(),
      });
    }
    state.approvals = state.approvals.filter((a) => a !== found);
    send("approvals", { kind: "approvals", approvals: state.approvals });
    return json(res, 200, { ok: true });
  }
  if (path === "/command-rules") return json(res, 200, state.rules);
  if (path === "/processes" || path === "/projects/candidates") {
    return json(res, 200, []);
  }
  if (path === "/projects") return json(res, 200, state.projects);
  return json(res, 404, { error: "Not found" });
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  // The tests' own controls: what the app sent, and a fresh start.
  if (url.pathname === "/__calls") return json(res, 200, state.calls);
  if (url.pathname === "/__reset") {
    state = fresh();
    for (const stream of streams) stream.end();
    streams.clear();
    return json(res, 200, { ok: true });
  }
  // Sets whether Crosswise is shared with the phone, for a test.
  if (url.pathname === "/__phone") {
    state.phoneShared = (await body(req))?.shared === true;
    return json(res, 200, { ok: true });
  }
  // Sets which AIs are on, for a test: { claude: "off", gpt: "key" }.
  if (url.pathname === "/__ai") {
    const routes = await body(req);
    state.ai.sides = ["claude", "gpt"].map((id) => side(id, routes?.[id] ?? "subscription"));
    return json(res, 200, { ok: true });
  }
  // Puts an approval on a chat task, as when its agent asks to run a command: { id, taskId, ... }.
  if (url.pathname === "/__approval") {
    const added = { verdict: null, createdAt: Date.now(), ...(await body(req)) };
    state.approvals.push(added);
    send("approvals", { kind: "approvals", approvals: state.approvals });
    return json(res, 200, { ok: true });
  }
  // Adds a queued coding task as the real queue would have it: { id, ask, status, note }.
  if (url.pathname === "/__queue") {
    const added = item({ createdAt: Date.now(), updatedAt: Date.now(), ...(await body(req)) });
    state.queue.items.push(added);
    send("queue", { kind: "queue", queue: state.queue });
    return json(res, 200, { ok: true });
  }
  // Puts a chat task to work and sends its agents' events, for the live office:
  // { task: { id, ask, status }, events: [{ type, taskId, agentId, vendor, ... }] }.
  if (url.pathname === "/__work") {
    const { task: patch, events = [] } = (await body(req)) ?? {};
    const at = Date.now();
    if (patch) {
      const i = state.tasks.findIndex((t) => t.id === patch.id);
      const next = task({
        createdAt: at,
        verdicts: [],
        ...state.tasks[i],
        ...patch,
        updatedAt: at,
      });
      if (i >= 0) state.tasks[i] = next;
      else state.tasks.unshift(next);
      send("task", { kind: "task", task: next });
    }
    for (const event of events) send("agent", { model: "m", at, ...event });
    return json(res, 200, { ok: true });
  }
  if (url.pathname.startsWith("/api/") && Date.now() < state.downUntil) {
    req.socket.destroy();
    return;
  }
  if (url.pathname.startsWith("/api/")) {
    const data = req.method === "GET" ? undefined : await body(req);
    if (url.pathname !== "/api/events") {
      const auth = req.headers.authorization;
      state.calls.push({
        method: req.method,
        path: url.pathname,
        body: data,
        ...(auth ? { auth } : {}),
      });
    }
    return api(req, res, url, data);
  }
  const file = normalize(join(dist, url.pathname === "/" ? "index.html" : url.pathname));
  const served =
    file.startsWith(dist) && existsSync(file) && statSync(file).isFile()
      ? file
      : join(dist, "index.html");
  res.writeHead(200, { "content-type": types[extname(served)] ?? "application/octet-stream" });
  createReadStream(served).pipe(res);
}).listen(port, "127.0.0.1", () => console.log(`e2e server on ${port}`));
