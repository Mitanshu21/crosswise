import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "@crosswise/core";
import { ScriptedToolProvider } from "@crosswise/core/testing";
import { CommandRules, fileRuleStore } from "@crosswise/shell";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aiSetup } from "./ai.js";
import { runningBrief, startBrief } from "./brief.js";
import { createHttpServer, type HttpOptions } from "./http.js";
import { MAX_NOTES, Notes } from "./notes.js";
import { Push } from "./push.js";
import { TaskService } from "./tasks.js";

/** A doer whose step waits until the task is cancelled. */
class HangingProvider extends ScriptedToolProvider {
  constructor(vendor: "anthropic" | "openai") {
    super(vendor, []);
  }
  override step(request: Parameters<ScriptedToolProvider["step"]>[0]) {
    return new Promise<never>((_, reject) => {
      request.signal?.addEventListener("abort", () => reject(request.signal?.reason));
    });
  }
}

const pass = JSON.stringify({ verdict: "pass", issues: [], confidence: 0.9 });
const servers: Array<{ close: () => void }> = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

describe("with only one AI", () => {
  it("says which models are set up and refuses a task for one that isn't", async () => {
    const bus = new EventBus();
    const tasks = new TaskService({
      bus,
      providers: { anthropic: new ScriptedToolProvider("anthropic", [{ text: "Hi" }], [pass]) },
    });
    const http = createHttpServer({
      bus,
      tasks,
      features: { github: false, brief: null, models: tasks.models() },
    });
    await new Promise<void>((resolve) => http.server.listen(0, "127.0.0.1", resolve));
    servers.push({ close: () => http.server.close() });
    const base = `http://127.0.0.1:${(http.server.address() as AddressInfo).port}`;
    const health = (await (await fetch(`${base}/api/health`)).json()) as {
      features: { models: string[] };
    };
    expect(health.features.models).toEqual(["anthropic"]);
    const post = (body: object) =>
      fetch(`${base}/api/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const refused = await post({ ask: "Hi", doer: "openai" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "GPT isn't set up here" });
    const created = await post({ ask: "Hi" });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ doer: "anthropic", reviewer: "anthropic" });
    await tasks.idle();
  });
});

async function start(
  options: {
    token?: string;
    maxBufferedBytes?: number;
    notes?: Notes;
    rules?: CommandRules;
    withBrief?: boolean;
    /** The doer never answers, so tasks stay running. */
    slowDoer?: boolean;
    phone?: NonNullable<HttpOptions["phone"]>;
    ai?: NonNullable<HttpOptions["ai"]>;
    restart?: NonNullable<HttpOptions["restart"]>;
    phoneAccess?: NonNullable<HttpOptions["phoneAccess"]>;
    push?: Push;
  } = {},
) {
  const bus = new EventBus();
  let http: ReturnType<typeof createHttpServer> | undefined;
  const tasks = new TaskService({
    bus,
    providers: {
      anthropic: options.slowDoer
        ? new HangingProvider("anthropic")
        : new ScriptedToolProvider("anthropic", [{ text: "Answer" }]),
      openai: new ScriptedToolProvider("openai", [], [pass]),
    },
    onChange: (change) => http?.broadcast(change),
  });
  const { withBrief, slowDoer: _slow, ...rest } = options;
  http = createHttpServer({
    bus,
    tasks,
    ...rest,
    ...(withBrief
      ? {
          startBrief: () => startBrief(tasks),
          briefRunning: () => runningBrief(tasks),
          features: { github: true, brief: { at: "08:30", timeZone: "Asia/Kolkata" } },
        }
      : {}),
  });
  await new Promise<void>((resolve) => http?.server.listen(0, "127.0.0.1", resolve));
  servers.push({
    close: () => {
      http?.server.closeAllConnections();
      http?.server.close();
    },
  });
  const { port } = http.server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}/api`, tasks, bus };
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

/** Reads SSE frames from a stream until `count` frames of the wanted event type arrive. */
async function readFrames(response: Response, count: number, type?: string) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("no body");
  const decoder = new TextDecoder();
  let buffer = "";
  const frames: Array<{ id: string | undefined; event: string | undefined; data: unknown }> = [];
  while (frames.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      const raw = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      end = buffer.indexOf("\n\n");
      if (raw.startsWith(":")) continue;
      const fields = Object.fromEntries(
        raw
          .split("\n")
          .map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 2)]),
      );
      if (type && fields.event !== type) continue;
      frames.push({ id: fields.id, event: fields.event, data: JSON.parse(fields.data ?? "null") });
    }
  }
  await reader.cancel();
  return frames;
}

describe("HTTP API", () => {
  it("reads and replaces the person's notes", async () => {
    const notes = new Notes({ now: () => 7 });
    const { base } = await start({ notes, token: "t" });
    const auth = { authorization: "Bearer t" };
    expect(await (await fetch(`${base}/notes`, { headers: auth })).json()).toEqual({
      text: "",
      updatedAt: 0,
    });
    const put = (body: unknown, headers: Record<string, string> = auth) =>
      fetch(`${base}/notes`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    const saved = await put({ text: " Short answers. " });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ text: "Short answers.", updatedAt: 7 });
    expect(notes.get().text).toBe("Short answers.");
    const stale = await put({ text: "from an old tab", baseUpdatedAt: 0 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ current: { text: "Short answers.", updatedAt: 7 } });
    expect((await put({ text: "ok", baseUpdatedAt: "7" })).status).toBe(400);
    expect((await put({ text: 5 })).status).toBe(400);
    expect((await put({ text: "x".repeat(MAX_NOTES + 1) })).status).toBe(413);
    expect((await put({ text: "sneaky" }, {})).status).toBe(401);
    expect(notes.get().text).toBe("Short answers.");
  });

  it("says what the server can do and starts a brief on request", async () => {
    const { base } = await start({ withBrief: true });
    expect(await (await fetch(`${base}/health`)).json()).toEqual({
      ok: true,
      features: { github: true, brief: { at: "08:30", timeZone: "Asia/Kolkata" } },
    });
    const res = await fetch(`${base}/brief`, { method: "POST" });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ origin: "brief", status: "working" });
    // A page on another port of this machine can't start one, not even with a plain form post.
    const forged = await fetch(`${base}/brief`, {
      method: "POST",
      headers: {
        origin: "http://localhost:3000",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "x=1",
    });
    expect(forged.status).toBe(403);
  });

  it("won't start a second brief while one is running", async () => {
    const { base, tasks } = await start({ withBrief: true, slowDoer: true });
    expect((await fetch(`${base}/brief`, { method: "POST" })).status).toBe(201);
    const again = await fetch(`${base}/brief`, { method: "POST" });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "A brief is already running" });
    expect(tasks.list()).toHaveLength(1);
    for (const t of tasks.list()) tasks.cancel(t.id);
    await tasks.idle();
  });

  it("has no brief route without the GitHub tools, and says so in health", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/brief`, { method: "POST" })).status).toBe(404);
    const health = (await (await fetch(`${base}/health`)).json()) as { features: unknown };
    expect(health.features).toEqual({
      github: false,
      brief: null,
    });
  });

  it("has no notes route when the server keeps none", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/notes`)).status).toBe(404);
  });

  it("creates a task, lists it and returns it by id", async () => {
    const { base, tasks } = await start();
    const created = await post(`${base}/tasks`, { ask: "Hi", doer: "anthropic" });
    expect(created.status).toBe(201);
    const task = (await created.json()) as { id: string };
    await tasks.idle();
    const one = await (await fetch(`${base}/tasks/${task.id}`)).json();
    expect(one).toMatchObject({ id: task.id, status: "done", result: "Answer" });
    const all = (await (await fetch(`${base}/tasks`)).json()) as unknown[];
    expect(all).toHaveLength(1);
    expect((await fetch(`${base}/tasks/nope`)).status).toBe(404);
  });

  it("lists the commands allowed for good and removes one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crosswise-rules-"));
    try {
      const rules = new CommandRules(fileRuleStore(join(dir, "rules.json")), {
        newId: () => "r1",
        now: () => 1,
      });
      await rules.add("run_command", "/repo", "pnpm test");
      const { base } = await start({ rules });
      expect(await (await fetch(`${base}/command-rules`)).json()).toEqual([
        { id: "r1", tool: "run_command", cwd: "/repo", command: "pnpm test", createdAt: 1 },
      ]);
      const remove = () => fetch(`${base}/command-rules/r1`, { method: "DELETE" });
      expect((await remove()).status).toBe(200);
      expect((await remove()).status).toBe(404);
      expect(rules.list()).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("answers 404 for command rules when commands are off", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/command-rules`)).status).toBe(404);
  });

  it("refuses to remember a yes for a tool that isn't a command, and leaves it waiting", async () => {
    const bus = new EventBus();
    const send = {
      name: "send",
      description: "Sends",
      inputSchema: { type: "object" },
      readOnly: false,
      run: async () => "sent",
    };
    const tasks = new TaskService({
      bus,
      providers: {
        anthropic: new ScriptedToolProvider("anthropic", [
          { toolCalls: [{ id: "c1", name: "send", input: {} }] },
          { text: "Sent" },
        ]),
        openai: new ScriptedToolProvider("openai", [], [pass, pass]),
      },
      tools: [send],
    });
    const http = createHttpServer({ bus, tasks });
    await new Promise<void>((resolve) => http.server.listen(0, "127.0.0.1", resolve));
    servers.push({
      close: () => {
        http.server.closeAllConnections();
        http.server.close();
      },
    });
    const { port } = http.server.address() as AddressInfo;
    tasks.create("Send it", "anthropic");
    for (let i = 0; i < 200 && tasks.approvals().length === 0; i++) {
      await new Promise((r) => setTimeout(r, 2));
    }
    const id = tasks.approvals()[0]?.id;
    const url = `http://127.0.0.1:${port}/api/approvals/${id}`;
    const refused = await post(url, { approved: true, remember: true });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "Only commands can be allowed for good" });
    expect(tasks.approvals()).toHaveLength(1);
    expect((await post(url, { approved: true })).status).toBe(200);
    await tasks.idle();
  });

  it("validates input", async () => {
    const { base } = await start();
    expect((await post(`${base}/tasks`, { ask: " " })).status).toBe(400);
    expect((await post(`${base}/tasks`, { ask: "x", doer: "gemini" })).status).toBe(400);
    expect((await post(`${base}/tasks`, { ask: "x", review: "maybe" })).status).toBe(400);
    const quick = await post(`${base}/tasks`, { ask: "x", review: "none" });
    expect(await quick.json()).toMatchObject({ noReview: true });
    expect((await post(`${base}/tasks`, [1])).status).toBe(400);
    const notJson = await fetch(`${base}/tasks`, { method: "POST", body: "ask=x" });
    expect(notJson.status).toBe(415);
    const big = await post(`${base}/tasks`, { ask: "x".repeat(70_000) });
    expect(big.status).toBe(413);
    expect((await post(`${base}/approvals/x`, { approved: "yes" })).status).toBe(400);
    expect((await post(`${base}/approvals/x`, { approved: true })).status).toBe(404);
    expect((await post(`${base}/approvals/x`, { approved: true, remember: "y" })).status).toBe(400);
    for (const remember of [{ pattern: "yes" }, { everywhere: 1 }, { other: true }, null, [true]]) {
      expect((await post(`${base}/approvals/x`, { approved: true, remember })).status).toBe(400);
    }
    expect(
      (await post(`${base}/approvals/x`, { approved: true, remember: { pattern: true } })).status,
    ).toBe(404);
    expect((await fetch(`${base}/nothing`)).status).toBe(404);
  });

  it("double-checks an answer on request, and refuses one that can't be", async () => {
    const { base, tasks } = await start();
    const created = (await (await post(`${base}/tasks`, { ask: "x", review: "none" })).json()) as {
      id: string;
    };
    await tasks.idle();
    const started = await post(`${base}/tasks/${created.id}/check`, {});
    expect(started.status).toBe(202);
    await expect.poll(() => tasks.get(created.id)?.verdicts.length).toBe(1);
    const again = await post(`${base}/tasks/${created.id}/check`, {});
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toContain(
      "wasn't reviewed can be double-checked",
    );
    expect((await post(`${base}/tasks/nope/check`, {})).status).toBe(409);
  });

  it("adds, tests and removes a device for notifications, refusing a bad subscription", async () => {
    const { createECDH } = await import("node:crypto");
    let status = 201;
    const push = await Push.open({
      file: join(mkdtempSync(join(tmpdir(), "crosswise-http-push-")), "push.json"),
      post: (async () => new Response(null, { status })) as unknown as typeof fetch,
      log: () => {},
    });
    const { base } = await start({ push });
    const put = (body: unknown) =>
      fetch(`${base}/push/devices`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const first = (await (await fetch(`${base}/push`)).json()) as { key: string; devices: [] };
    expect(first).toEqual({ key: push.publicKey, devices: [] });
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const subscription = {
      endpoint: "https://fcm.googleapis.com/fcm/send/abc",
      keys: {
        p256dh: ecdh.getPublicKey("base64url"),
        auth: Buffer.alloc(16).toString("base64url"),
      },
    };
    const kinds = { needsYou: true, ready: true, stopped: false };
    const bad = await put({
      subscription: { ...subscription, endpoint: "https://evil.example/x" },
      kinds,
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain("evil.example");
    expect((await put({ subscription, kinds: {} })).status).toBe(400);
    const added = await put({ subscription, name: "Pixel", kinds });
    expect(added.status).toBe(200);
    const device = (await added.json()) as { id: string };
    expect(device).toMatchObject({ name: "Pixel", kinds });
    expect(
      ((await (await fetch(`${base}/push`)).json()) as { devices: unknown[] }).devices,
    ).toEqual([device]);
    expect((await post(`${base}/push/devices/${device.id}/test`, {})).status).toBe(200);
    status = 403;
    const failed = await post(`${base}/push/devices/${device.id}/test`, {});
    expect(failed.status).toBe(502);
    expect(((await failed.json()) as { error: string }).error).toBe(
      "The push service answered 403",
    );
    const remove = () => fetch(`${base}/push/devices/${device.id}`, { method: "DELETE" });
    expect((await remove()).status).toBe(200);
    expect((await remove()).status).toBe(404);
    expect((await post(`${base}/push/devices/${device.id}/test`, {})).status).toBe(404);
    expect((await fetch(`${base}/push/other`)).status).toBe(404);
    expect((await post(`${base}/push/presence`, { looking: "q1" })).status).toBe(200);
    expect((await post(`${base}/push/presence`, {})).status).toBe(200);
    expect((await post(`${base}/push/presence`, { looking: 5 })).status).toBe(400);
  });

  it("shows the AIs and saves a change only from this computer, with its own mistakes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crosswise-http-ai-"));
    const ai = aiSetup({
      dir,
      env: {},
      canRestart: true,
      now: { claude: { route: "subscription", program: () => undefined }, gpt: { route: "off" } },
    });
    const { base } = await start({ ai });
    const view = (await (await fetch(`${base}/ai`)).json()) as { sides: unknown[] };
    expect(view).toMatchObject({ canRestart: true, here: true });
    expect(view.sides[0]).toMatchObject({
      id: "claude",
      route: "subscription",
      check: { ok: false },
    });
    const put = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}/ai`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    expect(await (await put({ claude: { route: "off" } })).json()).toEqual({
      error: "Keep at least one AI on: Crosswise needs one to work.",
    });
    const saved = await put({ gpt: { route: "subscription" } });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { sides: unknown[] }).sides[1]).toMatchObject({
      id: "gpt",
      next: "subscription",
    });
    // Through tailscale serve it's another device, even with this computer's host name.
    const elsewhere = await put({ gpt: { route: "off" } }, { "x-forwarded-host": "mac.ts.net" });
    expect(elsewhere.status).toBe(403);
    expect(await elsewhere.json()).toEqual({
      error: "Change your AIs on the computer that runs Crosswise",
    });
    expect((await fetch(`${base}/ai`, { headers: { "x-forwarded-proto": "https" } })).status).toBe(
      200,
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it("restarts on request from this computer, after answering, and only under pnpm start", async () => {
    const restart = vi.fn();
    const { base } = await start({ restart });
    expect((await post(`${base}/restart`, {}, { "x-forwarded-host": "mac.ts.net" })).status).toBe(
      403,
    );
    const answer = await post(`${base}/restart`, {});
    expect(answer.status).toBe(202);
    expect(await answer.json()).toEqual({ restarting: true });
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
    const without = await start();
    const refused = await post(`${without.base}/restart`, {});
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toContain(
      "wasn't started with pnpm start",
    );
  });

  it("turns phone access on from this computer with a restart, and hands over the token", async () => {
    const restart = vi.fn();
    const asked: Array<[boolean, number | undefined]> = [];
    const phoneAccess = {
      problem: { message: "Tailscale already shares port 443", port: 444 },
      request: (on: boolean, port?: number) => {
        asked.push([on, port]);
        return on ? { token: "t0ken" } : {};
      },
    };
    const phone = async () => ({ checks: [], phones: [] });
    const { base } = await start({ restart, phoneAccess, phone });
    expect(await (await fetch(`${base}/phone`)).json()).toEqual({
      checks: [],
      phones: [],
      access: { button: true, error: "Tailscale already shares port 443", port: 444 },
    });
    // Seen from the phone, there's no button.
    const remote = await fetch(`${base}/phone`, { headers: { "x-forwarded-host": "mac.ts.net" } });
    expect(((await remote.json()) as { access: unknown }).access).toMatchObject({ button: false });
    const on = await post(`${base}/phone/access`, { on: true, port: 444 });
    expect(on.status).toBe(202);
    expect(await on.json()).toEqual({ restarting: true, token: "t0ken" });
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
    expect(asked).toEqual([[true, 444]]);
    for (const bad of [{ on: "yes" }, { on: false, port: 444 }, { on: true, port: 70000 }]) {
      expect((await post(`${base}/phone/access`, bad)).status).toBe(400);
    }
    const elsewhere = await post(
      `${base}/phone/access`,
      { on: false },
      { "x-forwarded-host": "mac.ts.net" },
    );
    expect(elsewhere.status).toBe(403);
    expect(asked).toHaveLength(1);
    const unsupervised = await start({ phoneAccess, phone });
    expect((await post(`${unsupervised.base}/phone/access`, { on: true })).status).toBe(409);
    const view = await (await fetch(`${unsupervised.base}/phone`)).json();
    expect((view as { access: unknown }).access).toMatchObject({ button: false });
  });

  it("asks for an AI to be set up before a task, when there's none", async () => {
    const bus = new EventBus();
    const tasks = new TaskService({ bus, providers: {} });
    const http = createHttpServer({ bus, tasks });
    await new Promise<void>((resolve) => http.server.listen(0, "127.0.0.1", resolve));
    servers.push({ close: () => http.server.close() });
    const { port } = http.server.address() as AddressInfo;
    const answer = await post(`http://127.0.0.1:${port}/api/tasks`, { ask: "Hi" });
    expect(answer.status).toBe(409);
    expect(await answer.json()).toEqual({
      error: "No AI is set up yet. Pick Claude, GPT or both in Settings.",
    });
  });

  it("reports the phone checks behind the token, and only when they're set up", async () => {
    const phone = async () => ({ checks: [{ step: "token" as const, ok: true }], phones: [] });
    const { base } = await start({ token: "s3cret", phone });
    expect((await fetch(`${base}/phone`)).status).toBe(401);
    const answer = await fetch(`${base}/phone`, { headers: { authorization: "Bearer s3cret" } });
    expect(await answer.json()).toEqual({
      checks: [{ step: "token", ok: true }],
      phones: [],
      access: { button: false },
    });
    const without = await start({});
    expect((await fetch(`${without.base}/phone`)).status).toBe(404);
  });

  it("requires the token when one is set, by header, or by query on the stream only", async () => {
    const { base } = await start({ token: "s3cret" });
    const auth = (value: string) => ({ headers: { authorization: value } });
    expect((await fetch(`${base}/health`)).status).toBe(401);
    expect((await fetch(`${base}/health`, auth("Bearer wrong"))).status).toBe(401);
    expect((await fetch(`${base}/health`, auth("Bearer s3cret"))).status).toBe(200);
    expect((await fetch(`${base}/health?token=s3cret`)).status).toBe(401);
    const stream = await fetch(`${base}/events?token=s3cret`);
    expect(stream.status).toBe(200);
    await stream.body?.cancel();
  });

  it("refuses other hosts and cross-site origins", async () => {
    const { base, tasks } = await start();
    const probe = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const url = new URL(`${base}/approvals`);
        const req = request(
          { host: url.hostname, port: url.port, path: url.pathname, headers },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
    expect(await probe({ host: "evil.example" })).toBe(403);
    expect(await probe({ origin: "https://evil.example" })).toBe(403);
    expect(await probe({ origin: "null" })).toBe(403);
    // Same machine, another port: a different site, so refused.
    expect(await probe({ origin: "http://localhost:5173" })).toBe(403);
    expect(await probe({ origin: "http://127.0.0.1:1" })).toBe(403);
    // The page this server serves, and the dev proxy, which passes its own host along.
    expect(await probe({ origin: new URL(base).origin })).toBe(200);
    expect(await probe({ host: "localhost:5173", origin: "http://localhost:5173" })).toBe(200);
    // Default ports: an HTTPS page on port 443 and a plain one on 80.
    expect(await probe({ host: "localhost:443", origin: "https://localhost" })).toBe(200);
    expect(await probe({ host: "LOCALHOST:80", origin: "http://localhost" })).toBe(200);
    expect(await probe({ host: "localhost:443", origin: "http://localhost" })).toBe(403);
    expect(await probe({})).toBe(200);
    const cancel = await fetch(`${base}/tasks/x/cancel`, {
      method: "POST",
      headers: { origin: "https://evil.example" },
    });
    expect(cancel.status).toBe(403);
    expect(tasks.list()).toEqual([]);
  });

  it("starts each stream with a snapshot of tasks and approvals", async () => {
    const { base, tasks } = await start();
    await post(`${base}/tasks`, { ask: "Hi" });
    await tasks.idle();
    const [snapshot] = await readFrames(await fetch(`${base}/events`), 1, "snapshot");
    expect(snapshot?.data).toMatchObject({ tasks: [{ ask: "Hi", status: "done" }], approvals: [] });
  });

  it("drops a client that stops reading", async () => {
    const { base, bus } = await start({ maxBufferedBytes: 1 });
    const stream = await fetch(`${base}/events`);
    for (let i = 0; i < 2000; i++) {
      bus.publish({
        type: "agent.state",
        taskId: "t",
        agentId: "a",
        vendor: "openai",
        model: "m",
        at: i,
        state: "thinking",
        label: "x".repeat(500),
      });
    }
    const reader = stream.body?.getReader();
    let closed = false;
    try {
      for (let i = 0; i < 10_000 && !closed; i++) {
        const { done } = (await reader?.read()) ?? { done: true };
        closed = done;
      }
    } catch {
      closed = true;
    }
    expect(closed).toBe(true);
  });

  it("streams agent events with ids and task changes, and replays after an id", async () => {
    const { base, tasks, bus } = await start();
    const stream = await fetch(`${base}/events`);
    expect(stream.headers.get("content-type")).toMatch(/text\/event-stream/);
    const reading = readFrames(stream, 2, "task");
    await post(`${base}/tasks`, { ask: "Hi" });
    await tasks.idle();
    const frames = await reading;
    expect(frames[0]?.data).toMatchObject({ kind: "task", task: { status: "working" } });

    const all = bus.since(0);
    const replay = await fetch(`${base}/events`, {
      headers: { "last-event-id": String(all.length - 1) },
    });
    const [last] = await readFrames(replay, 1, "agent");
    expect(last?.id).toBe(String(all.length));
  });
});
