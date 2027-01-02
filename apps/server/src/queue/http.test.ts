import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CodeRequest, type CodingAgent, EventBus } from "@crosswise/core";
import { ScriptedProvider, ScriptedToolProvider } from "@crosswise/core/testing";
import { CommandRules, fileRuleStore, ProcessManager } from "@crosswise/shell";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpServer, type StreamChange } from "../http.js";
import { TaskService } from "../tasks.js";
import { QueueService } from "./service.js";

const pass = JSON.stringify({ verdict: "pass", issues: [], confidence: 0.9 });
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

const agent: CodingAgent = {
  vendor: "anthropic",
  model: "fake",
  readsFiles: true,
  async code({ cwd, prompt }: CodeRequest) {
    const name = /add (\w+\.txt)/i.exec(prompt)?.[1] ?? "x.txt";
    writeFileSync(join(cwd, name), `${name}\n`);
    return { text: `Wrote ${name}.`, usage: { inputTokens: 1, outputTokens: 1 }, refused: [] };
  },
};

async function start() {
  const top = mkdtempSync(join(tmpdir(), "crosswise-qhttp-"));
  const project = join(top, "app");
  mkdirSync(project);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "me@example.com");
  git("config", "user.name", "Me");
  git("commit", "-q", "--allow-empty", "-m", "Start");
  const processes = await ProcessManager.create({ projects: [project] });
  const rules = new CommandRules(fileRuleStore(join(top, "rules.json")));
  await rules.load();
  const bus = new EventBus();
  const changes: StreamChange[] = [];
  let http: ReturnType<typeof createHttpServer> | undefined;
  const queue = new QueueService({
    agents: { anthropic: agent },
    reviewers: {
      anthropic: new ScriptedProvider("anthropic", []),
      openai: new ScriptedProvider("openai", [pass, pass, pass]),
    },
    processes,
    rules,
    worktrees: join(top, "worktrees"),
    onChange: (view) => {
      changes.push({ kind: "queue", queue: view });
      http?.broadcast({ kind: "queue", queue: view });
    },
  });
  await queue.restore();
  const tasks = new TaskService({
    bus,
    providers: {
      anthropic: new ScriptedToolProvider("anthropic", []),
      openai: new ScriptedToolProvider("openai", []),
    },
  });
  http = createHttpServer({ bus, tasks, queue, processes, token: "t0k" });
  await new Promise<void>((resolve) => http?.server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    await queue.close();
    http?.server.closeAllConnections();
    http?.server.close();
    rmSync(top, { recursive: true, force: true });
  });
  const { port } = http.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}/api/queue`;
  const call = async (method: string, path = "", body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      headers: {
        authorization: "Bearer t0k",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // biome-ignore lint/suspicious/noExplicitAny: test reads JSON bodies freely
    return { status: response.status, body: (await response.json()) as any };
  };
  return { call, project: processes.projects[0] as string, base, changes, queue };
}

async function until(
  call: (m: string, p?: string) => Promise<{ body: unknown }>,
  id: string,
  status: string,
) {
  for (let i = 0; i < 200; i++) {
    const { body } = await call("GET");
    const item = (body as { items: Array<{ id: string; status: string }> }).items.find(
      (x) => x.id === id,
    );
    if (item?.status === status) return item;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`never ${status}`);
}

describe("/api/queue", () => {
  it("queues a task, shows it, its diff and its git status, and merges it", async () => {
    const { call, project } = await start();
    const added = await call("POST", "", { project, ask: "Add a.txt" });
    expect(added.status).toBe(201);
    const { id } = added.body;
    await until(call, id, "ready");
    const diff = await call("GET", `/${id}/diff`);
    expect(diff.body.text).toContain("+a.txt");
    expect((await call("GET", "/git")).body.items[id]).toEqual({ uncommitted: 0 });
    const merged = await call("POST", `/${id}/merge`);
    expect(merged.body.status).toBe("merged");
    expect((await call("DELETE", `/${id}`)).status).toBe(200);
    expect((await call("GET")).body.items).toEqual([]);
  });

  it("sets each project's commands and pauses and resumes the queue", async () => {
    const { call, project, changes } = await start();
    expect((await call("PUT", "/settings", { project, test: "true" })).body).toEqual({
      test: "true",
    });
    const storage = await call("GET", "/storage");
    expect(storage.status).toBe(200);
    expect(storage.body).toMatchObject({ folders: [], leftover: [], keepDays: 7 });
    expect((await call("POST", "/storage/remove", { folder: 5 })).status).toBe(400);
    const outside = await call("POST", "/storage/remove", { folder: project });
    expect(outside.status).toBe(400);
    expect(outside.body.error).toBe("That isn't a task folder Crosswise made");
    expect((await call("POST", "/pause")).status).toBe(200);
    const { body } = await call("GET");
    expect(body).toMatchObject({
      paused: true,
      settings: { [project]: { test: "true" } },
      doers: ["anthropic"],
    });
    const queued = await call("POST", "", { project, ask: "Add b.txt" });
    const second = await call("POST", "", { project, ask: "Add c.txt" });
    expect((await call("POST", `/${second.body.id}/up`)).status).toBe(200);
    expect((await call("GET")).body.items.map((i: { ask: string }) => i.ask)).toEqual([
      "Add c.txt",
      "Add b.txt",
    ]);
    expect((await call("POST", `/${queued.body.id}/cancel`)).status).toBe(200);
    expect(changes.at(-1)).toMatchObject({ kind: "queue" });
    await call("POST", "/resume");
    await until(call, second.body.id, "ready");
  });

  it("sets how many tasks run at once, from 1 to 5", async () => {
    const { call } = await start();
    expect((await call("GET")).body).toMatchObject({ atOnce: 3, maxAtOnce: 5 });
    expect(await call("PUT", "/at-once", { count: 2 })).toMatchObject({
      status: 200,
      body: { atOnce: 2 },
    });
    expect((await call("GET")).body.atOnce).toBe(2);
    for (const count of [0, 9, "3", undefined]) {
      expect(await call("PUT", "/at-once", { count })).toMatchObject({
        status: 400,
        body: { error: "Pick from 1 to 5 tasks at once" },
      });
    }
    expect((await call("POST", "/at-once")).status).toBe(405);
  });

  it("edits a waiting task and adds to it", async () => {
    const { call, project } = await start();
    await call("POST", "/pause");
    const added = await call("POST", "", { project, ask: "Add a file" });
    const id = added.body.id as string;
    expect(await call("PUT", `/${id}`, { ask: "Add two files" })).toMatchObject({
      status: 200,
      body: { ask: "Add two files" },
    });
    expect((await call("PUT", `/${id}`, { ask: 3 })).status).toBe(400);
    expect(await call("POST", `/${id}/more`, { text: "Name them a and b" })).toMatchObject({
      status: 200,
      body: { more: [{ text: "Name them a and b" }] },
    });
    expect(await call("POST", `/${id}/more`, { text: " " })).toMatchObject({
      status: 400,
      body: { error: "Say what to add" },
    });
    expect((await call("POST", "/nope/more", { text: "x" })).status).toBe(404);
  });

  it("answers bad requests with the reason", async () => {
    const { call, project, base } = await start();
    expect(await call("POST", "", { project: "/etc", ask: "x" })).toMatchObject({
      status: 400,
      body: { error: "That isn't one of the project folders" },
    });
    expect((await call("POST", "", { project, ask: 3 })).status).toBe(400);
    expect((await call("POST", "", { project, ask: "x", doer: "other" })).status).toBe(400);
    expect(await call("POST", "", { project, ask: "x", review: "maybe" })).toMatchObject({
      status: 400,
      body: { error: "review must be auto, always or none" },
    });
    const quick = await call("POST", "", { project, ask: "y", review: "none" });
    expect(quick.body).toMatchObject({ noReview: true });
    expect((await call("POST", "/nope/merge")).status).toBe(404);
    expect((await call("GET", "/pause")).status).toBe(405);
    const { body } = await call("POST", "", { project, ask: "Add d.txt" });
    await until(call, body.id, "ready");
    expect(await call("POST", `/${body.id}/cancel`)).toMatchObject({ status: 409 });
    expect(await call("POST", `/${body.id}/from-last-commit`)).toMatchObject({
      status: 409,
      body: { error: "Only a task waiting on uncommitted files can start without them" },
    });
    expect((await call("POST", `/${body.id}/explode`)).status).toBe(404);
    expect((await fetch(base)).status).toBe(401);
  });
});
