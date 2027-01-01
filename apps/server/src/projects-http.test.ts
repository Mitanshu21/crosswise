import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "@crosswise/core";
import { ScriptedToolProvider } from "@crosswise/core/testing";
import { CommandRules, fileRuleStore, ProcessManager } from "@crosswise/shell";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpServer, type StreamChange } from "./http.js";
import { Projects } from "./projects.js";
import { TaskService } from "./tasks.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function start() {
  const top = await realpath(await mkdtemp(join(tmpdir(), "crosswise-phttp-")));
  const home = join(top, "home");
  const app = join(home, "code", "app");
  mkdirSync(app, { recursive: true });
  execFileSync("git", ["init", "-q", app]);
  const processes = await ProcessManager.create({ projects: [] });
  const rules = new CommandRules(fileRuleStore(join(top, "rules.json")));
  await rules.load();
  const changes: StreamChange[] = [];
  let http: ReturnType<typeof createHttpServer> | undefined;
  const projects = await Projects.open({
    processes,
    rules,
    startup: [],
    file: join(top, "projects.json"),
    home,
    canAdd: true,
    onChange: (list) => {
      changes.push({ kind: "projects", projects: list });
      http?.broadcast({ kind: "projects", projects: list });
    },
  });
  const bus = new EventBus();
  const tasks = new TaskService({
    bus,
    providers: {
      anthropic: new ScriptedToolProvider("anthropic", []),
      openai: new ScriptedToolProvider("openai", []),
    },
  });
  http = createHttpServer({
    bus,
    tasks,
    processes,
    projects,
    token: "t0k",
    features: { github: false, brief: null, projects: [] },
  });
  await new Promise<void>((resolve) => http?.server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    await processes.stopAll();
    http?.server.closeAllConnections();
    http?.server.close();
    await rm(top, { recursive: true, force: true });
  });
  const { port } = http.server.address() as AddressInfo;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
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
  return { call, app, changes };
}

describe("/api/projects", () => {
  it("lists candidates, adds a project only with confirm, shows it in health, and removes it", async () => {
    const { call, app, changes } = await start();
    expect(await call("GET", "/projects")).toEqual({ status: 200, body: [] });
    expect((await call("GET", "/projects/candidates")).body).toEqual([app]);
    expect(await call("POST", "/projects", { folder: app })).toEqual({
      status: 400,
      body: { error: "Confirm adding the project" },
    });
    const added = await call("POST", "/projects", { folder: app, confirm: true });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ folder: app, name: "app", source: "app" });
    expect(changes.at(-1)).toEqual({ kind: "projects", projects: [added.body] });
    const health = await call("GET", "/health");
    expect(health.body.features).toMatchObject({ projects: [app], addProjects: true });
    expect(await call("POST", "/projects", { folder: app, confirm: true })).toEqual({
      status: 409,
      body: { error: "app is already a project" },
    });
    expect((await call("POST", "/projects", { folder: "/etc", confirm: true })).status).toBe(400);
    expect(await call("POST", "/projects/remove", { folder: app })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect((await call("GET", "/health")).body.features.projects).toEqual([]);
    expect((await call("POST", "/projects/remove", { folder: app })).status).toBe(404);
    expect((await call("POST", "/projects/remove", {})).status).toBe(400);
    expect((await call("DELETE", "/projects")).status).toBe(405);
    expect((await call("GET", "/projects/other")).status).toBe(404);
  });

  it("reads a project's git status and changes, and pushes its branch", async () => {
    const { call, app } = await start();
    const run = (...args: string[]) => execFileSync("git", ["-C", app, ...args]).toString();
    run("config", "user.email", "t@example.com");
    run("config", "user.name", "T");
    writeFileSync(join(app, "a.txt"), "one\n");
    run("add", ".");
    run("commit", "-qm", "first");
    const remote = `${app}-origin.git`;
    execFileSync("git", ["init", "-q", "--bare", remote]);
    run("remote", "add", "origin", remote);
    const branch = run("rev-parse", "--abbrev-ref", "HEAD").trim();
    run("push", "-q", "origin", branch);
    await call("POST", "/projects", { folder: app, confirm: true });

    writeFileSync(join(app, "a.txt"), "two\n");
    writeFileSync(join(app, "b.txt"), "new\n");
    run("commit", "-qam", "second");
    writeFileSync(join(app, "c.txt"), "untracked\n");
    expect((await call("GET", "/projects/git")).body).toEqual([
      { folder: app, branch, uncommitted: 2, unpushed: 1, origin: true },
    ]);
    const changes = await call("GET", `/projects/changes?folder=${encodeURIComponent(app)}`);
    expect(changes.body.files).toEqual([
      { status: "??", path: "b.txt" },
      { status: "??", path: "c.txt" },
    ]);
    expect(changes.body.more).toBe(false);
    expect(changes.body.commits).toEqual([
      { sha: expect.stringMatching(/^[0-9a-f]{7,}$/), subject: "second" },
    ]);

    expect(await call("POST", "/projects/push", { folder: app })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect((await call("GET", "/projects/git")).body[0].unpushed).toBe(0);
    expect(execFileSync("git", ["-C", remote, "log", "--format=%s", branch]).toString()).toBe(
      "second\nfirst\n",
    );

    expect((await call("GET", "/projects/changes")).status).toBe(400);
    expect((await call("GET", "/projects/changes?folder=/nope")).status).toBe(404);
    expect((await call("POST", "/projects/push", { folder: "/nope" })).status).toBe(404);
  });

  it("starts a chat about a project only for a project that is here", async () => {
    const { call, app } = await start();
    expect(await call("POST", "/tasks", { ask: "What is a?", project: app })).toEqual({
      status: 400,
      body: { error: "That isn't one of your projects" },
    });
    await call("POST", "/projects", { folder: app, confirm: true });
    const chat = await call("POST", "/tasks", { ask: "What is a?", project: app });
    expect(chat.status).toBe(201);
    expect(chat.body.project).toBe(app);
    expect((await call("POST", "/tasks", { ask: "Hi", project: `${app}/..` })).status).toBe(400);
    expect((await call("POST", "/tasks", { ask: "Hi", project: 5 })).status).toBe(400);
  });
});
