import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CodeRequest, CodeResult, CodingAgent, Vendor } from "@crosswise/core";
import { EventBus, SAME_AI_REVIEW } from "@crosswise/core";
import { ScriptedProvider } from "@crosswise/core/testing";
import { CommandRules, fileRuleStore, ProcessManager } from "@crosswise/shell";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { uncommitted } from "./git.js";
import { QueueService, type QueueServiceOptions, settingsFromOld } from "./service.js";
import { fileQueueStore } from "./store.js";
import type { QueueItem, QueueStatus } from "./types.js";

const pass = JSON.stringify({ verdict: "pass", issues: [], confidence: 0.9 });
const revise = JSON.stringify({
  verdict: "revise",
  issues: [{ claim: "hello.txt", problem: "Says hi, not hello", evidence: "diff" }],
  confidence: 0.8,
});

type Script = (
  request: CodeRequest,
  call: number,
) => Promise<string | undefined> | string | undefined;

/** A coding agent that runs `script` in the task folder instead of a model. */
class FakeAgent implements CodingAgent {
  readonly requests: CodeRequest[] = [];
  constructor(
    readonly vendor: Vendor,
    readonly script: Script,
    readonly readsFiles = true,
    readonly model = `${vendor}-fake`,
  ) {}
  async code(request: CodeRequest): Promise<CodeResult> {
    this.requests.push(request);
    const text = (await this.script(request, this.requests.length)) ?? "Done.";
    return { text, usage: { inputTokens: 100, outputTokens: 10 }, refused: [] };
  }
}

const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

let top: string;
let project: string;
let services: QueueService[];

beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "crosswise-queue-"));
  project = join(top, "app");
  mkdirSync(project);
  sh(project, "init", "-q", "-b", "main");
  sh(project, "config", "user.email", "me@example.com");
  sh(project, "config", "user.name", "Me");
  writeFileSync(join(project, "README.md"), "# App\n");
  sh(project, "add", ".");
  sh(project, "commit", "-q", "-m", "Start");
  services = [];
});

afterEach(async () => {
  for (const service of services) await service.close();
  rmSync(top, { recursive: true, force: true });
});

async function setup(
  agents: Partial<Record<Vendor, CodingAgent>>,
  reviews: string[] = [pass, pass, pass],
  extra: Partial<QueueServiceOptions> = {},
  more: string[] = [],
) {
  const processes = await ProcessManager.create({ projects: [project, ...more] });
  const rules = new CommandRules(fileRuleStore(join(top, "rules.json")));
  await rules.load();
  const reviewers = {
    anthropic: new ScriptedProvider("anthropic", reviews),
    openai: new ScriptedProvider("openai", reviews),
  };
  const real = processes.projects[0] as string;
  const service = new QueueService({
    agents,
    reviewers,
    processes,
    rules,
    worktrees: join(top, "worktrees"),
    recheckMs: 50,
    ...extra,
  });
  services.push(service);
  await service.restore();
  return { service, reviewers, rules, processes, project: real };
}

async function until(
  service: QueueService,
  id: string,
  statuses: QueueStatus[],
): Promise<QueueItem> {
  for (let i = 0; i < 400; i++) {
    const item = service.get(id);
    if (item && statuses.includes(item.status)) return item;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out; status is ${service.get(id)?.status}: ${service.get(id)?.note}`);
}

const writes =
  (file: string, text: string): Script =>
  ({ cwd }) => {
    writeFileSync(join(cwd, file), text);
    return `Wrote ${file}.`;
  };

/** Another git project beside the first, with one commit. */
function secondProject(name = "site"): string {
  const dir = join(top, name);
  mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "me@example.com");
  sh(dir, "config", "user.name", "Me");
  writeFileSync(join(dir, "README.md"), `# ${name}\n`);
  sh(dir, "add", ".");
  sh(dir, "commit", "-q", "-m", "Start");
  return dir;
}

/** A script that waits until `open` is called, so a test can hold tasks mid-edit. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const started: string[] = [];
  const script: Script = async ({ cwd }) => {
    started.push(cwd);
    await opened;
    writeFileSync(join(cwd, "done.txt"), "done\n");
    return "Wrote done.txt.";
  };
  return { script, open: () => open(), started };
}

describe("tasks at once", () => {
  it("runs tasks from different projects at the same time", async () => {
    const other = secondProject();
    const held = gate();
    const { service, processes } = await setup(
      { anthropic: new FakeAgent("anthropic", held.script) },
      [pass, pass, pass],
      {},
      [other],
    );
    const [app, site] = processes.projects as [string, string];
    const a = service.add(app, "Change the app");
    const b = service.add(site, "Change the site");
    await until(service, a.id, ["editing"]);
    await until(service, b.id, ["editing"]);
    for (let i = 0; i < 200 && held.started.length < 2; i++)
      await new Promise((r) => setTimeout(r, 25));
    // Both agents are at work before either finishes.
    expect(held.started).toHaveLength(2);
    expect(service.view()).toMatchObject({ atOnce: 3, maxAtOnce: 5 });
    held.open();
    expect((await until(service, a.id, ["ready", "parked"])).status).toBe("ready");
    expect((await until(service, b.id, ["ready", "parked"])).status).toBe("ready");
  });

  it("runs tasks in the same project side by side, each in its own folder", async () => {
    const held = gate();
    const { service, project: folder } = await setup({
      anthropic: new FakeAgent("anthropic", held.script),
    });
    const a = service.add(folder, "First change");
    const b = service.add(folder, "Second change");
    for (let i = 0; i < 200 && held.started.length < 2; i++)
      await new Promise((r) => setTimeout(r, 25));
    expect(new Set(held.started).size).toBe(2);
    held.open();
    const [x, y] = [
      await until(service, a.id, ["ready", "parked"]),
      await until(service, b.id, ["ready", "parked"]),
    ];
    expect([x.status, y.status]).toEqual(["ready", "ready"]);
    expect(x.branch).not.toBe(y.branch);
  });

  it("holds the rest at the limit, says why, and starts one as soon as a task finishes", async () => {
    const held = gate();
    const { service, project: folder } = await setup({
      anthropic: new FakeAgent("anthropic", held.script),
    });
    service.setAtOnce(1);
    const a = service.add(folder, "First change");
    const b = service.add(folder, "Second change");
    await until(service, a.id, ["editing"]);
    await new Promise((r) => setTimeout(r, 100));
    expect(service.get(b.id)).toMatchObject({
      status: "queued",
      note: "Waiting: a task is already running. It starts when one finishes.",
    });
    held.open();
    await until(service, a.id, ["ready"]);
    expect((await until(service, b.id, ["ready", "parked"])).status).toBe("ready");
  });

  it("starts waiting tasks at once when the limit goes up", async () => {
    const held = gate();
    const { service, project: folder } = await setup({
      anthropic: new FakeAgent("anthropic", held.script),
    });
    service.setAtOnce(1);
    service.add(folder, "First change");
    const b = service.add(folder, "Second change");
    await new Promise((r) => setTimeout(r, 100));
    expect(service.get(b.id)?.status).toBe("queued");
    expect(service.setAtOnce(2)).toBe(2);
    await until(service, b.id, ["editing"]);
    expect(service.view().atOnce).toBe(2);
    held.open();
  });

  it("refuses a limit outside 1 to 5, and keeps the one chosen across a restart", async () => {
    const store = fileQueueStore(join(top, "queue.json"));
    const { service } = await setup(
      { anthropic: new FakeAgent("anthropic", writes("a", "a")) },
      [],
      { store },
    );
    for (const bad of [0, 6, 1.5, Number.NaN]) {
      expect(() => service.setAtOnce(bad)).toThrow("Pick from 1 to 5 tasks at once");
    }
    service.setAtOnce(4);
    await new Promise((r) => setTimeout(r, 50));
    await service.close();
    const { service: again } = await setup(
      { anthropic: new FakeAgent("anthropic", writes("a", "a")) },
      [],
      { store },
    );
    expect(again.view().atOnce).toBe(4);
  });

  it("puts every running task back in line when the queue reaches its spend limit", async () => {
    const held = gate();
    const { service, project: folder } = await setup(
      { anthropic: new FakeAgent("anthropic", held.script) },
      [pass, pass],
      { limits: { runTokens: 100 } },
    );
    const a = service.add(folder, "First change");
    const b = service.add(folder, "Second change");
    for (let i = 0; i < 200 && held.started.length < 2; i++)
      await new Promise((r) => setTimeout(r, 25));
    held.open();
    for (const id of [a.id, b.id]) {
      for (let i = 0; i < 400 && !service.get(id)?.note?.includes("spend limit"); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(service.get(id)).toMatchObject({ status: "queued", attempts: [] });
    }
    expect(service.view().paused).toBe(true);
  });

  it("cancels one running task without touching the others, and stops them all on close", async () => {
    const held = gate();
    const { service, project: folder } = await setup({
      anthropic: new FakeAgent("anthropic", held.script),
    });
    const a = service.add(folder, "First change");
    const b = service.add(folder, "Second change");
    for (let i = 0; i < 200 && held.started.length < 2; i++)
      await new Promise((r) => setTimeout(r, 25));
    service.cancel(a.id);
    held.open();
    expect((await until(service, a.id, ["cancelled"])).status).toBe("cancelled");
    expect((await until(service, b.id, ["ready", "parked"])).status).toBe("ready");
  });
});

describe("QueueService", () => {
  it("edits in a folder of its own, tests, reviews the real diff, and merges on request", async () => {
    const agent = new FakeAgent("anthropic", writes("hello.txt", "hello\n"));
    const { service, reviewers, project: folder } = await setup({ anthropic: agent });
    service.setSettings(folder, { test: "test -f hello.txt", review: "always" });
    const { id } = service.add(folder, "Add hello.txt saying hello");

    const ready = await until(service, id, ["ready", "parked"]);
    expect(ready.status).toBe("ready");
    expect(ready.attempts).toHaveLength(1);
    expect(ready.attempts[0]?.tests?.ok).toBe(true);
    expect(ready.change).toMatchObject({ files: 1, added: 1, removed: 0, paths: ["hello.txt"] });
    expect(ready.reviewer).toBe("openai");
    // The agent worked in the task's own folder, not the project, which is untouched.
    const [request] = agent.requests;
    expect(request?.cwd).toBe(ready.folder);
    expect(request?.cwd.startsWith(join(top, "worktrees"))).toBe(true);
    expect(existsSync(join(folder, "hello.txt"))).toBe(false);
    expect(sh(folder, "status", "--porcelain")).toBe("");
    expect(sh(folder, "log", "-1", "--format=%s", ready.branch as string)).toBe(
      "Add hello.txt saying hello",
    );
    // The other vendor's model saw the real diff and the test output.
    const review = reviewers.openai.requests[0]?.messages[0]?.content ?? "";
    expect(review).toContain("+hello");
    expect(review).toContain("`test -f hello.txt` exited with code 0");
    expect(reviewers.anthropic.requests).toHaveLength(0);

    const merged = await service.merge(id);
    expect(merged.status).toBe("merged");
    expect(readFileSync(join(folder, "hello.txt"), "utf8")).toBe("hello\n");
    expect(sh(folder, "log", "-1", "--format=%s")).toBe(
      "Merge queued task: Add hello.txt saying hello",
    );
    expect(existsSync(ready.folder as string)).toBe(false);
    expect(sh(folder, "branch", "--list", ready.branch as string)).toBe("");
  });

  it("has the same AI review when the project is set that way, without the editor's summary", async () => {
    const agent = new FakeAgent("anthropic", writes("hello.txt", "hello\n"));
    const { service, reviewers, project: folder } = await setup({ anthropic: agent });
    expect(() => service.setSettings(folder, { review: "both" as never })).toThrow(
      "review must be auto, always or none",
    );
    expect(() => service.setSettings(folder, { reviewer: "both" as never })).toThrow(
      "reviewer must be other or same",
    );
    expect(
      service.setSettings(folder, { test: "true", review: "always", reviewer: "same" }),
    ).toEqual({
      test: "true",
      review: "always",
      reviewer: "same",
    });
    const { id } = service.add(folder, "Add hello.txt saying hello");
    const ready = await until(service, id, ["ready", "parked"]);
    expect(ready).toMatchObject({ status: "ready", doer: "anthropic", reviewer: "anthropic" });
    expect(reviewers.openai.requests).toHaveLength(0);
    const [review] = reviewers.anthropic.requests;
    expect(review?.system).toContain(SAME_AI_REVIEW);
    expect(review?.messages[0]?.content).toContain("+hello");
    expect(review?.messages[0]?.content).not.toContain("Wrote hello.txt.");

    // Set back to the other AI, the next task gets GPT again.
    expect(service.setSettings(folder, { test: "true", reviewer: "other" })).toEqual({
      test: "true",
    });
    expect(service.add(folder, "Another").reviewer).toBe("openai");
  });

  it("has the one AI there is review its own changes", async () => {
    const agent = new FakeAgent("openai", writes("hello.txt", "hello\n"));
    const gpt = new ScriptedProvider("openai", [pass]);
    const { service, project: folder } = await setup({ openai: agent }, [], {
      reviewers: { openai: gpt },
    });
    const { id } = service.add(folder, "Add hello.txt saying hello");
    const ready = await until(service, id, ["ready", "parked"]);
    expect(ready).toMatchObject({ status: "ready", doer: "openai", reviewer: "openai" });
    expect(gpt.requests[0]?.system).toContain(SAME_AI_REVIEW);
  });

  it("sends a change back once with the reviewer's issues, then accepts the fix", async () => {
    const agent = new FakeAgent("openai", (request, call) =>
      writes("hello.txt", call === 1 ? "hi\n" : "hello\n")(request, call),
    );
    const { service, project: folder } = await setup({ openai: agent }, [revise, pass]);
    const { id } = service.add(folder, "Add hello.txt saying hello");
    const item = await until(service, id, ["ready", "parked"]);
    expect(item.status).toBe("ready");
    expect(item.attempts.map((a) => a.verdict?.verdict)).toEqual(["revise", "pass"]);
    const second = agent.requests[1]?.prompt ?? "";
    expect(second).toContain("sent back");
    expect(second).toContain("Says hi, not hello");
    // Both tries are commits on the task's branch, so the reviewer sees the whole change.
    expect(item.change?.added).toBe(1);
  });

  it("parks a task that still fails after the send-back, keeping its folder", async () => {
    const agent = new FakeAgent("anthropic", writes("hello.txt", "hi\n"));
    const { service, project: folder } = await setup({ anthropic: agent });
    service.setSettings(folder, { test: "grep -q hello hello.txt" });
    const { id } = service.add(folder, "Add hello.txt saying hello");
    const item = await until(service, id, ["ready", "parked"]);
    expect(item.status).toBe("parked");
    expect(item.note).toBe("It failed the tests or the review twice, so it stopped.");
    expect(item.stop).toBe("still-wrong");
    expect(item.attempts.map((a) => a.tests?.ok)).toEqual([false, false]);
    expect(agent.requests[1]?.prompt).toContain("The tests failed");
    expect(existsSync(item.folder as string)).toBe(true);
    await expect(service.merge(id)).rejects.toThrow("Only a ready task");
  });

  it("with no review, lets the tests alone decide, and asks no AI", async () => {
    const agent = new FakeAgent("anthropic", writes("hello.txt", "hello\n"));
    const { service, reviewers, project: folder } = await setup({ anthropic: agent });
    service.setSettings(folder, { test: "grep -q hello hello.txt" });
    const { id, noReview } = service.add(folder, "Add hello.txt", "anthropic", "none");
    expect(noReview).toBe(true);
    const item = await until(service, id, ["ready", "parked"]);
    expect(item.status).toBe("ready");
    expect(item.attempts.map((a) => [a.tests?.ok, a.verdict])).toEqual([[true, undefined]]);
    expect(reviewers.openai.requests).toHaveLength(0);
    expect(reviewers.anthropic.requests).toHaveLength(0);
  });

  it("skips the review for every task when the project is set to no review", async () => {
    const agent = new FakeAgent("anthropic", writes("hello.txt", "hello\n"));
    const { service, reviewers, project: folder } = await setup({ anthropic: agent });
    expect(
      service.setSettings(folder, { test: "grep -q hello hello.txt", review: "none" }),
    ).toEqual({
      test: "grep -q hello hello.txt",
      review: "none",
    });
    const { id, noReview } = service.add(folder, "Add hello.txt");
    expect(noReview).toBe(true);
    const item = await until(service, id, ["ready", "parked"]);
    expect(item.status).toBe("ready");
    expect(reviewers.openai.requests).toHaveLength(0);
    expect(reviewers.anthropic.requests).toHaveLength(0);
    // A task can still ask for a review over the setting.
    expect(service.add(folder, "Another", "anthropic", "always")).toMatchObject({
      alwaysReview: true,
    });
    expect(service.add(folder, "Again", "anthropic", "auto").noReview).toBeUndefined();
    // And back to Auto: no longer marked unreviewed.
    service.setSettings(folder, { review: "auto" });
    expect(service.add(folder, "Third", "anthropic").noReview).toBeUndefined();
  });

  it("in Auto, skips the review of a small change the tests passed, and says why", async () => {
    const agent = new FakeAgent("anthropic", writes("hello.ts", "export const hello = 1;\n"));
    const { service, reviewers, project: folder } = await setup({ anthropic: agent });
    service.setSettings(folder, { test: "true" });
    const { id, noReview, alwaysReview } = service.add(folder, "Add hello");
    expect([noReview, alwaysReview]).toEqual([undefined, undefined]);
    const item = await until(service, id, ["ready", "parked"]);
    expect(item.status).toBe("ready");
    expect(item.attempts[0]?.reviewNote).toBe("Review skipped: 1 line in 1 file, tests passed");
    expect(reviewers.openai.requests).toHaveLength(0);
  });

  it("in Auto, reviews a change the tests can't check, or one that touches a risky path", async () => {
    const untested = new FakeAgent("anthropic", writes("hello.ts", "export const hello = 1;\n"));
    const first = await setup({ anthropic: untested }, [pass]);
    const a = first.service.add(first.project, "Add hello");
    const one = await until(first.service, a.id, ["ready", "parked"]);
    expect(one.attempts[0]?.reviewNote).toBe("Reviewed: no tests are set to check it");
    expect(first.reviewers.openai.requests).toHaveLength(1);

    const risky = new FakeAgent("anthropic", writes("auth.ts", "export const ok = true;\n"));
    const second = await setup({ anthropic: risky }, [pass]);
    second.service.setSettings(second.project, { test: "true" });
    const b = second.service.add(second.project, "Change auth");
    const two = await until(second.service, b.id, ["ready", "parked"]);
    expect(two.attempts[0]?.reviewNote).toBe("Reviewed: it touches auth.ts");
    expect(second.reviewers.openai.requests).toHaveLength(1);
  });

  it("keeps a project saved with the same AI reviewing as it was: every change, same AI", () => {
    const settings = { review: "same" as never, test: "true" };
    settingsFromOld(settings);
    expect(settings).toEqual({ review: "always", reviewer: "same", test: "true" });
    const auto = { test: "true" };
    settingsFromOld(auto);
    expect(auto).toEqual({ test: "true" });
  });

  it("with no review, sends failing tests back once, then stops", async () => {
    const agent = new FakeAgent("anthropic", writes("hello.txt", "hi\n"));
    const { service, reviewers, project: folder } = await setup({ anthropic: agent });
    service.setSettings(folder, { test: "grep -q hello hello.txt" });
    const { id } = service.add(folder, "Add hello.txt saying hello", undefined, "none");
    const item = await until(service, id, ["ready", "parked"]);
    expect(item.stop).toBe("still-wrong");
    expect(item.attempts.map((a) => a.tests?.ok)).toEqual([false, false]);
    expect(agent.requests[1]?.prompt).toContain("The tests failed");
    expect(reviewers.openai.requests).toHaveLength(0);
  });

  it("lets each task choose when it's reviewed, over the project's setting; who is the project's", async () => {
    const { service, project: folder } = await setup({
      anthropic: new FakeAgent("anthropic", writes("a.txt", "a\n")),
    });
    expect(service.add(folder, "A", "anthropic")).toMatchObject({ reviewer: "openai" });
    expect(service.add(folder, "B", "anthropic", "always")).toMatchObject({ alwaysReview: true });
    expect(service.add(folder, "C", "anthropic", "none")).toMatchObject({ noReview: true });
    service.setSettings(folder, { review: "always", reviewer: "same" });
    expect(service.add(folder, "D", "anthropic")).toMatchObject({
      reviewer: "anthropic",
      alwaysReview: true,
    });
    const auto = service.add(folder, "E", "anthropic", "auto");
    expect([auto.alwaysReview, auto.noReview, auto.reviewer]).toEqual([
      undefined,
      undefined,
      "anthropic",
    ]);
  });

  it("says the editor waits while the other model reviews", async () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.subscribe(({ event: e }) => {
      if (e.type === "agent.state") seen.push(`${e.agentId.split(":")[1]}: ${e.label}`);
    });
    const agent = new FakeAgent("anthropic", writes("hello.txt", "hello\n"));
    const { service, project: folder } = await setup({ anthropic: agent }, [pass], { bus });
    service.setSettings(folder, { test: "true", review: "always" });
    const { id } = service.add(folder, "Add hello.txt");
    await until(service, id, ["ready"]);
    const tests = seen.indexOf("doer: Running tests");
    expect(seen[tests + 1]).toBe("doer: Waiting for the review");
    expect(seen[tests + 2]).toMatch(/^reviewer: /);
  });

  it("reads the status without taking the lock the person's own git needs", async () => {
    const index = join(project, ".git", "index");
    // A touched file makes a plain `git status` rewrite the index, under its lock.
    const touch = () =>
      utimesSync(join(project, "README.md"), new Date(), new Date(Date.now() - 5e6));
    touch();
    const before = statSync(index).ino;
    expect(await uncommitted(project)).toEqual([]);
    expect(statSync(index).ino).toBe(before);
    sh(project, "status");
    expect(statSync(index).ino).not.toBe(before);
  });

  it("parks a task that changed nothing, without a review", async () => {
    const agent = new FakeAgent("anthropic", () => "Nothing to do: it already says hello.");
    const { service, reviewers, project: folder } = await setup({ anthropic: agent });
    const { id } = service.add(folder, "Make it say hello");
    const item = await until(service, id, ["ready", "parked"]);
    expect(item.status).toBe("parked");
    expect(item.note).toContain("made no changes");
    expect(item.stop).toBe("no-changes");
    expect(item.attempts[0]?.summary).toBe("Nothing to do: it already says hello.");
    expect(reviewers.openai.requests).toHaveLength(0);
  });

  it("runs only allowed commands for the agent, and records the rest", async () => {
    const outputs: string[] = [];
    const agent = new FakeAgent("anthropic", async ({ cwd, callTool }) => {
      writeFileSync(join(cwd, "a.txt"), "a\n");
      for (const command of ["echo tests ran", "cat ~/.ssh/id_rsa", "git status"]) {
        const result = await callTool({ name: "run_command", input: { command } });
        outputs.push(`${result.isError}:${result.content}`);
      }
      return "Done.";
    });
    const { service, rules, project: folder } = await setup({ anthropic: agent });
    service.setSettings(folder, { test: "echo tests ran" });
    await rules.add("run_command", folder, "git status");
    const { id } = service.add(folder, "Add a.txt");
    const item = await until(service, id, ["ready", "parked"]);
    expect(outputs[0]).toMatch(/^false:The command exited with code 0\.\ntests ran/);
    expect(outputs[1]).toMatch(/^true:Not allowed here/);
    expect(outputs[2]).toMatch(/^false:The command exited with code 0\.\nOn branch crosswise\//);
    expect(item.attempts[0]?.declined).toEqual(["cat ~/.ssh/id_rsa"]);
  });

  it("gives an agent that can't read files Crosswise's read tools, held to its folder", async () => {
    const seen: string[] = [];
    const agent = new FakeAgent(
      "openai",
      async ({ cwd, tools, callTool }) => {
        seen.push(...tools.map((t) => t.name));
        seen.push((await callTool({ name: "read_file", input: { path: "README.md" } })).content);
        seen.push(
          (await callTool({ name: "read_file", input: { path: "../../../../etc/passwd" } }))
            .content,
        );
        writeFileSync(join(cwd, "b.txt"), "b\n");
        return "Done.";
      },
      false,
    );
    const claude = new FakeAgent("anthropic", ({ tools }) => {
      seen.push(`claude:${tools.map((t) => t.name).join(",")}`);
      return undefined;
    });
    const { service, project: folder } = await setup({ openai: agent, anthropic: claude });
    const { id } = service.add(folder, "Add b.txt", "openai");
    await until(service, id, ["ready", "parked"]);
    expect(seen.slice(0, 4)).toEqual(["read_file", "list_files", "search", "run_command"]);
    expect(seen[4]).toContain("1\t# App");
    expect(seen[5]).toMatch(/outside the task folder|doesn't exist/);
    const other = service.add(folder, "Look", "anthropic");
    await until(service, other.id, ["ready", "parked"]);
    expect(seen.at(-1)).toBe("claude:run_command");
  });

  it("waits while the project has uncommitted changes, and starts once they're committed", async () => {
    const agent = new FakeAgent("anthropic", writes("c.txt", "c\n"));
    const { service, project: folder } = await setup({ anthropic: agent });
    writeFileSync(join(folder, "draft.md"), "work in progress\n");
    const { id } = service.add(folder, "Add c.txt");
    const blocked = await until(service, id, ["blocked"]);
    expect(blocked.wait).toEqual({ kind: "uncommitted", count: 1, files: ["draft.md"] });
    expect(blocked.note).toBe(
      "1 file in app isn't committed. Commit or stash it, or start from the last commit without it.",
    );
    expect(agent.requests).toHaveLength(0);
    sh(folder, "add", ".");
    sh(folder, "commit", "-q", "-m", "Draft");
    expect((await until(service, id, ["ready"])).base?.sha).toBe(sh(folder, "rev-parse", "HEAD"));
  });

  it("keeps the count current, and says when the files keep changing", async () => {
    const agent = new FakeAgent("anthropic", writes("c.txt", "c\n"));
    const { service, project: folder } = await setup({ anthropic: agent });
    writeFileSync(join(folder, "a.md"), "1\n");
    const { id } = service.add(folder, "Add c.txt");
    await until(service, id, ["blocked"]);
    // Something else keeps writing: more files, then the same file again.
    writeFileSync(join(folder, "b.md"), "2\n");
    const more = async (check: (item: QueueItem) => boolean) => {
      for (let i = 0; i < 200; i++) {
        const item = service.get(id);
        if (item && check(item)) return item;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`never: ${JSON.stringify(service.get(id)?.wait)}`);
    };
    const changing = await more((i) => i.wait?.kind === "uncommitted" && i.wait.count === 2);
    expect(changing.wait).toMatchObject({ changing: true, files: ["a.md", "b.md"] });
    expect(changing.note).toContain(
      "They keep changing, so another app, such as an editor, a dev server or another agent, may be writing there.",
    );
    // Left alone, it stops saying so.
    const settled = await more((i) => i.wait?.kind === "uncommitted" && !i.wait.changing);
    expect(settled.note).toBe(
      "2 files in app aren't committed. Commit or stash them, or start from the last commit without them.",
    );
    expect(agent.requests).toHaveLength(0);
  });

  it("starts from the last commit on request, leaving uncommitted files out and untouched", async () => {
    const agent = new FakeAgent("anthropic", writes("c.txt", "c\n"));
    const { service, project: folder } = await setup({ anthropic: agent });
    writeFileSync(join(folder, "draft.md"), "work in progress\n");
    const { id } = service.add(folder, "Add c.txt");
    await until(service, id, ["blocked"]);
    service.startFromLastCommit(id);
    const ready = await until(service, id, ["ready", "parked"]);
    expect(ready).toMatchObject({ status: "ready", fromLastCommit: true });
    expect(ready.wait).toBeUndefined();
    expect(ready.base?.sha).toBe(sh(folder, "rev-parse", "HEAD"));
    expect(existsSync(join(ready.folder as string, "draft.md"))).toBe(false);
    expect(readFileSync(join(folder, "draft.md"), "utf8")).toBe("work in progress\n");
    // Merging still waits for them to be committed or stashed.
    await expect(service.merge(id)).rejects.toThrow(/Commit or stash/);
    expect(() => service.startFromLastCommit(id)).toThrow("Only a task waiting on uncommitted");
  });

  it("waits for a first commit in a folder just made with git init", async () => {
    rmSync(join(project, ".git"), { recursive: true, force: true });
    rmSync(join(project, "README.md"));
    sh(project, "init", "-q", "-b", "main");
    sh(project, "config", "user.email", "me@example.com");
    sh(project, "config", "user.name", "Me");
    const agent = new FakeAgent("anthropic", writes("c.txt", "c\n"));
    const { service, project: folder } = await setup({ anthropic: agent });
    const { id } = service.add(folder, "Add c.txt");
    const blocked = await until(service, id, ["blocked"]);
    expect(blocked.note).toBe(
      "app has no commits yet. Make a first commit, and the task starts by itself.",
    );
    expect(blocked.wait).toEqual({ kind: "no-commits" });
    expect(() => service.startFromLastCommit(id)).toThrow("Only a task waiting on uncommitted");
    expect(agent.requests).toHaveLength(0);
    writeFileSync(join(folder, "README.md"), "# App\n");
    sh(folder, "add", ".");
    sh(folder, "commit", "-q", "-m", "Start");
    expect((await until(service, id, ["ready"])).base?.sha).toBe(sh(folder, "rev-parse", "HEAD"));
  });

  it("waits for disk space before making a task folder, and starts once there's room", async () => {
    let free = 1.5 * 1024 ** 3;
    const agent = new FakeAgent("anthropic", writes("d.txt", "d\n"));
    const { service, project: folder } = await setup({ anthropic: agent }, undefined, {
      freeSpace: async () => free,
    });
    const { id } = service.add(folder, "Add d.txt");
    const blocked = await until(service, id, ["blocked"]);
    expect(blocked.wait).toEqual({ kind: "disk", free, need: 2 * 1024 ** 3 });
    expect(blocked.note).toBe(
      "Only 1.5 GB is free on the disk, and a new task folder needs at least 2.0 GB. Free some space, such as old task folders under Settings, Storage, and the task starts by itself.",
    );
    expect(agent.requests).toHaveLength(0);
    free = 10 * 1024 ** 3;
    expect((await until(service, id, ["ready", "parked"])).status).toBe("ready");
  });

  it("removes a stopped or cancelled task's folder after the days it's kept, keeping the task", async () => {
    let now = Date.now();
    const agent = new FakeAgent("anthropic", () => "Nothing to change.");
    const { service, project: folder } = await setup({ anthropic: agent }, undefined, {
      now: () => now,
      keepDays: 7,
    });
    const { id } = service.add(folder, "Look around");
    const parked = await until(service, id, ["parked"]);
    const kept = parked.folder as string;
    expect(existsSync(kept)).toBe(true);
    now += 6 * 24 * 60 * 60_000;
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(kept)).toBe(true);
    now += 2 * 24 * 60 * 60_000;
    // Done once the task no longer names its folder; the folder goes a moment before that.
    for (let i = 0; i < 200 && service.get(id)?.folder; i++)
      await new Promise((r) => setTimeout(r, 25));
    expect(existsSync(kept)).toBe(false);
    const after = service.get(id);
    expect(after?.folder).toBeUndefined();
    expect(after?.status).toBe("parked");
    expect(after?.note).toContain("Its folder was removed after 7 days, so Try again starts over.");
    expect(sh(folder, "branch", "--list", "crosswise/*")).toBe("");
  });

  it("measures the task folders, finds ones no task owns, and removes only those", async () => {
    const agent = new FakeAgent("anthropic", () => "Nothing to change.");
    const { service, project: folder } = await setup({ anthropic: agent }, undefined, {
      folderSize: async (f) => (f.endsWith("stray") ? 5 : 100),
      freeSpace: async () => 50 * 1024 ** 3,
    });
    const { id } = service.add(folder, "Look around");
    const parked = await until(service, id, ["parked"]);
    const root = join(top, "worktrees");
    const group = dirname(parked.folder as string);
    const stray = join(group, "stray");
    mkdirSync(stray);
    writeFileSync(join(stray, "x"), "x");
    const storage = await service.storage();
    expect(storage).toEqual({
      folders: [
        {
          id,
          project: folder,
          ask: "Look around",
          status: "parked",
          bytes: 100,
          updatedAt: parked.updatedAt,
        },
      ],
      leftover: [{ folder: stray, bytes: 5 }],
      free: 50 * 1024 ** 3,
      keepDays: 7,
      minFree: 2 * 1024 ** 3,
    });
    await expect(service.removeLeftover(parked.folder as string)).rejects.toThrow(
      "A task still uses that folder",
    );
    await expect(service.removeLeftover(folder)).rejects.toThrow("isn't a task folder");
    await expect(service.removeLeftover(group)).rejects.toThrow("isn't a task folder");
    await expect(service.removeLeftover(join(root, "..", "app"))).rejects.toThrow(
      "isn't a task folder",
    );
    await service.removeLeftover(stray);
    expect(existsSync(stray)).toBe(false);
    expect(existsSync(parked.folder as string)).toBe(true);
    expect((await service.storage()).leftover).toEqual([]);
  });

  it("removes the folder of a finished task dropped from the list", async () => {
    // Works until it's cancelled, so each task is cancelled with its folder made.
    const agent = new FakeAgent(
      "anthropic",
      ({ signal }) =>
        new Promise<string>((resolve) => signal?.addEventListener("abort", () => resolve("x"))),
    );
    const { service, project: folder } = await setup({ anthropic: agent }, undefined, {
      maxFinished: 1,
    });
    const cancelled = async (ask: string) => {
      const started = agent.requests.length;
      const { id } = service.add(folder, ask);
      for (let i = 0; i < 200 && agent.requests.length === started; i++)
        await new Promise((r) => setTimeout(r, 25));
      const item = service.get(id) as QueueItem;
      service.cancel(id);
      await until(service, id, ["cancelled"]);
      return { id, folder: item.folder as string };
    };
    const first = await cancelled("Look around");
    const kept = first.folder;
    expect(existsSync(kept)).toBe(true);
    await cancelled("Look again");
    for (let i = 0; i < 200 && existsSync(kept); i++) await new Promise((r) => setTimeout(r, 25));
    expect(service.get(first.id)).toBeUndefined();
    expect(existsSync(kept)).toBe(false);
  });

  it("measures at most four folders at a time", async () => {
    let now = 0;
    let most = 0;
    const agent = new FakeAgent("anthropic", () => "Done.");
    const { service } = await setup({ anthropic: agent }, undefined, {
      folderSize: async () => {
        most = Math.max(most, ++now);
        await new Promise((r) => setTimeout(r, 20));
        now--;
        return 1;
      },
    });
    for (let i = 0; i < 9; i++)
      mkdirSync(join(top, "worktrees", "app-x", `f${i}`), { recursive: true });
    const { leftover } = await service.storage();
    expect(leftover).toHaveLength(9);
    expect(leftover.every((f) => f.bytes === 1)).toBe(true);
    expect(most).toBe(4);
  });

  it("removes a worktree no task owns from its project's git too", async () => {
    const agent = new FakeAgent("anthropic", () => "Nothing to change.");
    const { service, project: folder } = await setup({ anthropic: agent });
    const { id } = service.add(folder, "Look around");
    const parked = await until(service, id, ["parked"]);
    await service.discard(id);
    // A worktree the list lost track of, as before this fix when old tasks were dropped.
    const lost = join(dirname(parked.folder as string), "lost");
    sh(folder, "worktree", "add", "-q", "-b", "crosswise/lost", lost);
    expect((await service.storage()).leftover.map((l) => l.folder)).toEqual([lost]);
    await service.removeLeftover(lost);
    expect(existsSync(lost)).toBe(false);
    expect(sh(folder, "worktree", "list")).not.toContain("lost");
  });

  it("cancels a task while its setup command runs, without starting the agent", async () => {
    const agent = new FakeAgent("anthropic", writes("c.txt", "c\n"));
    const { service, project: folder, processes } = await setup({ anthropic: agent });
    service.setSettings(folder, { setup: `node -e "setTimeout(() => {}, 5000)"` });
    const { id } = service.add(folder, "Add c.txt");
    for (let i = 0; i < 200 && !processes.list().some((p) => p.status === "running"); i++)
      await new Promise((r) => setTimeout(r, 25));
    service.cancel(id);
    const item = await until(service, id, ["cancelled", "parked"]);
    expect(item.status).toBe("cancelled");
    expect(agent.requests).toHaveLength(0);
  });

  it("doesn't start the agent when Crosswise stops while a task's folder is made", async () => {
    const agent = new FakeAgent("anthropic", writes("c.txt", "c\n"));
    const { service, project: folder } = await setup({ anthropic: agent });
    const { id } = service.add(folder, "Add c.txt");
    await service.close();
    expect(service.get(id)?.status).toBe("queued");
    expect(agent.requests).toHaveLength(0);
  });

  it("flags sensitive paths and commits with the project's hooks off", async () => {
    const marker = join(top, "hook-ran");
    writeFileSync(join(project, ".git", "hooks", "pre-commit"), `#!/bin/sh\ntouch ${marker}\n`, {
      mode: 0o755,
    });
    const agent = new FakeAgent("anthropic", ({ cwd }) => {
      mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
      writeFileSync(join(cwd, ".github", "workflows", "ci.yml"), "on: push\n");
      writeFileSync(join(cwd, "package.json"), "{}\n");
      writeFileSync(join(cwd, "src.ts"), "export {};\n");
      return "Done.";
    });
    const { service, project: folder } = await setup({ anthropic: agent });
    const item = await until(service, service.add(folder, "Set up CI").id, ["ready"]);
    expect(item.sensitive).toEqual([".github/workflows/ci.yml", "package.json"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("stops a running task on cancel, keeps its folder, and starts the next", async () => {
    const agent = new FakeAgent("anthropic", (request, call) => {
      if (call === 1) {
        return new Promise((_, reject) => {
          // Like a real CLI, it stops at once on a signal that's already aborted.
          if (request.signal?.aborted) return reject(request.signal.reason);
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason));
        });
      }
      return writes("d.txt", "d\n")(request, call);
    });
    const { service, project: folder } = await setup({ anthropic: agent });
    const first = service.add(folder, "Slow task");
    const second = service.add(folder, "Add d.txt");
    await until(service, first.id, ["editing"]);
    while (agent.requests.length === 0) await new Promise((r) => setTimeout(r, 10));
    service.cancel(first.id);
    expect((await until(service, first.id, ["cancelled"])).folder).toBeDefined();
    expect((await until(service, second.id, ["ready"])).status).toBe("ready");
    await service.retry(first.id);
    expect(service.get(first.id)?.folder).toBeUndefined();
  });

  it("parks a task at its token limit, and pauses the queue at the queue's", async () => {
    const agent = new FakeAgent("anthropic", writes("e.txt", "e\n"));
    const { service, project: folder } = await setup({ anthropic: agent }, [revise, revise], {
      limits: { taskTokens: 110 },
    });
    const item = await until(service, service.add(folder, "Add e.txt").id, ["parked"]);
    expect(item.note).toContain("spent its limit of 110 tokens");
    expect(item.attempts).toHaveLength(1);

    const other = new FakeAgent("anthropic", writes("f.txt", "f\n"));
    const paused = await setup({ anthropic: other }, [pass, pass], { limits: { runTokens: 100 } });
    // One at a time, so which task crosses the limit is known.
    paused.service.setAtOnce(1);
    const a = paused.service.add(paused.project, "Add f.txt");
    const b = paused.service.add(paused.project, "Add g.txt");
    for (let i = 0; i < 400 && !paused.service.view().paused; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const waiting = paused.service.get(a.id);
    expect(waiting).toMatchObject({
      status: "queued",
      note: expect.stringContaining("spend limit"),
    });
    expect(paused.service.view()).toMatchObject({
      paused: true,
      pauseNote: expect.stringContaining("100 tokens"),
    });
    expect(paused.service.get(b.id)?.status).toBe("queued");
    expect(other.requests).toHaveLength(1);
    expect(waiting?.attempts).toEqual([]);
    // Resumed, it starts the task again from its last commit, and pauses again at the limit.
    paused.service.resume();
    while (other.requests.length < 2) await new Promise((r) => setTimeout(r, 10));
    expect(other.requests[1]?.cwd).toBe(other.requests[0]?.cwd);
    for (let i = 0; i < 400 && !paused.service.view().paused; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(paused.service.get(a.id)?.attempts).toEqual([]);

    // A limit crossed during a review lets that task finish, then the queue pauses.
    const third = new FakeAgent("anthropic", writes("j.txt", "j\n"));
    const later = await setup({ anthropic: third }, [pass, pass], { limits: { runTokens: 120 } });
    later.service.setAtOnce(1);
    const c = later.service.add(later.project, "Add j.txt");
    const d = later.service.add(later.project, "Add k.txt");
    expect((await until(later.service, c.id, ["ready"])).usage).toEqual({
      inputTokens: 110,
      outputTokens: 15,
    });
    expect(later.service.view().paused).toBe(true);
    expect(later.service.get(d.id)?.status).toBe("queued");
    expect(third.requests).toHaveLength(1);
  });

  it("refuses to merge onto another branch, over uncommitted work, or across a conflict", async () => {
    const agent = new FakeAgent("anthropic", writes("README.md", "# App by queue\n"));
    const { service, project: folder } = await setup({ anthropic: agent });
    const { id } = await until(service, service.add(folder, "Rename the title").id, ["ready"]);

    sh(folder, "checkout", "-q", "-b", "other");
    await expect(service.merge(id)).rejects.toThrow("Switch app to main");
    sh(folder, "checkout", "-q", "main");
    writeFileSync(join(folder, "notes.txt"), "mine\n");
    await expect(service.merge(id)).rejects.toThrow("Commit or stash the 1 changed files");
    rmSync(join(folder, "notes.txt"));
    writeFileSync(join(folder, "README.md"), "# App by me\n");
    sh(folder, "commit", "-qam", "Mine");
    await expect(service.merge(id)).rejects.toThrow("conflicts with newer changes on main");
    expect(sh(folder, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(folder, "README.md"), "utf8")).toBe("# App by me\n");
    expect(service.get(id)?.status).toBe("ready");
  });

  it("pushes the branch, marks merged tasks pushed, and reports git status", async () => {
    const remote = join(top, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    sh(project, "remote", "add", "origin", remote);
    sh(project, "push", "-q", "-u", "origin", "main");
    const agent = new FakeAgent("anthropic", writes("h.txt", "h\n"));
    const { service, project: folder } = await setup({ anthropic: agent });
    const { id } = await until(service, service.add(folder, "Add h.txt").id, ["ready"]);
    expect((await service.gitStatus()).items[id]).toEqual({ uncommitted: 0 });
    await service.merge(id);
    expect((await service.gitStatus()).projects[0]).toMatchObject({
      branch: "main",
      uncommitted: 0,
      unpushed: 2,
    });
    await service.push(folder);
    expect(service.get(id)?.status).toBe("pushed");
    expect((await service.gitStatus()).projects[0]?.unpushed).toBe(0);
    expect(
      execFileSync("git", ["--git-dir", remote, "log", "-1", "--format=%s", "main"], {
        encoding: "utf8",
      }),
    ).toContain("Merge queued task: Add h.txt");
  });

  it("tells a branch never pushed from one behind origin, with no upstream set", async () => {
    const { service, project: folder } = await setup({
      anthropic: new FakeAgent("anthropic", writes("x", "x\n")),
    });
    expect((await service.gitStatus()).projects[0]).toEqual({
      folder,
      branch: "main",
      uncommitted: 0,
      origin: false,
    });
    const remote = join(top, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    sh(folder, "remote", "add", "origin", remote);
    sh(folder, "checkout", "-q", "-b", "feature");
    // Not on origin at all yet: no count, but there is somewhere to push.
    expect((await service.gitStatus()).projects[0]).toMatchObject({
      branch: "feature",
      origin: true,
    });
    expect((await service.gitStatus()).projects[0]?.unpushed).toBeUndefined();
    await service.push(folder);
    expect((await service.gitStatus()).projects[0]?.unpushed).toBe(0);
    writeFileSync(join(folder, "more.txt"), "more\n");
    sh(folder, "add", "more.txt");
    sh(folder, "commit", "-qm", "More");
    expect((await service.gitStatus()).projects[0]?.unpushed).toBe(1);
  });

  it("keeps the queue across restarts; a task cut off goes back in line with its folder", async () => {
    const path = join(top, "queue.json");
    const agent = new FakeAgent(
      "anthropic",
      (request) =>
        new Promise((_, reject) => {
          // Like a real CLI, it stops at once on a signal that's already aborted.
          if (request.signal?.aborted) return reject(request.signal.reason);
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason));
        }),
    );
    const first = await setup({ anthropic: agent }, [], { store: fileQueueStore(path) });
    const { id } = first.service.add(first.project, "Add i.txt");
    first.service.setSettings(first.project, { test: "true" });
    while (agent.requests.length === 0) await new Promise((r) => setTimeout(r, 10));
    await first.service.close();
    const saved = JSON.parse(readFileSync(path, "utf8"));
    expect(saved.items[0]).toMatchObject({ id, status: "queued" });
    expect(saved.settings[first.project]).toEqual({ test: "true" });

    const again = new FakeAgent("anthropic", writes("i.txt", "i\n"));
    const second = await setup({ anthropic: again }, [pass], { store: fileQueueStore(path) });
    const item = await until(second.service, id, ["ready"]);
    expect(item.folder).toBe(saved.items[0].folder);
    expect(again.requests[0]?.cwd).toBe(saved.items[0].folder);
  });

  it("reads why an old task stopped from its note, as saved before the reasons were kept", async () => {
    const path = join(top, "old-queue.json");
    const old = (id: string, note: string) => ({
      id,
      project,
      ask: "what tech stack this app uses",
      status: "parked",
      note,
      doer: "anthropic",
      reviewer: "openai",
      sensitive: [],
      attempts: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: 1,
      updatedAt: 1,
    });
    writeFileSync(
      path,
      JSON.stringify({
        items: [
          old("a", "The agent made no changes. Its summary says why."),
          old("b", "It still wasn't right after one send-back."),
          old("c", "The setup command failed:\nnpm ERR!"),
          old("d", "It spent its limit of 5,000,000 tokens."),
          old("e", "codex failed: command not found"),
        ],
        settings: {},
        paused: false,
        runTokens: 0,
      }),
    );
    const { service } = await setup(
      { anthropic: new FakeAgent("anthropic", writes("x", "x")) },
      [],
      {
        store: fileQueueStore(path),
      },
    );
    expect(["a", "b", "c", "d", "e"].map((id) => service.get(id)?.stop)).toEqual([
      "no-changes",
      "still-wrong",
      "setup",
      "limit",
      "error",
    ]);
  });

  it("checks what it's given", async () => {
    const { service, project: folder } = await setup({
      anthropic: new FakeAgent("anthropic", () => ""),
    });
    expect(() => service.add("/etc", "x")).toThrow("isn't one of the project folders");
    expect(() => service.add(folder, "  ")).toThrow("empty");
    expect(() => service.add(folder, "x", "openai")).toThrow("No coding agent for openai");
    expect(() => service.setSettings(folder, { test: "a\nb" })).toThrow("one line");
    expect(service.setSettings(folder, { test: " pnpm test ", setup: "" })).toEqual({
      test: "pnpm test",
    });
    expect(
      () =>
        new QueueService({
          ...({} as QueueServiceOptions),
          agents: {},
          processes: { projects: [] } as never,
          limits: {},
        }),
    ).toThrow("needs a coding agent");
  });

  it("leaves out what the tests wrote, and starts over when its folder was removed", async () => {
    const agent = new FakeAgent("anthropic", (request, call) =>
      writes("hello.txt", call === 1 ? "hi\n" : "hello\n")(request, call),
    );
    const { service, project: folder } = await setup({ anthropic: agent }, [pass, pass]);
    service.setSettings(folder, { test: "echo report > report.txt; grep -q hello hello.txt" });
    const item = await until(service, service.add(folder, "Add hello.txt saying hello").id, [
      "ready",
    ]);
    expect(item.attempts).toHaveLength(2);
    expect(item.change?.paths).toEqual(["hello.txt"]);

    const stuck = new FakeAgent(
      "anthropic",
      (request) =>
        new Promise((_, reject) => {
          // Like a real CLI, it stops at once on a signal that's already aborted.
          if (request.signal?.aborted) return reject(request.signal.reason);
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason));
        }),
    );
    const path = join(top, "q.json");
    const first = await setup({ anthropic: stuck }, [], { store: fileQueueStore(path) });
    const { id } = first.service.add(first.project, "Add z.txt");
    while (stuck.requests.length === 0) await new Promise((r) => setTimeout(r, 10));
    const old = first.service.get(id)?.folder as string;
    await first.service.close();
    sh(first.project, "worktree", "remove", "--force", old);
    const again = new FakeAgent("anthropic", writes("z.txt", "z\n"));
    const second = await setup({ anthropic: again }, [pass], { store: fileQueueStore(path) });
    const done = await until(second.service, id, ["ready"]);
    expect(done.change?.paths).toEqual(["z.txt"]);
    expect(again.requests[0]?.cwd).toBe(done.folder);
  });

  it("lets go of a project only once its tasks are merged or discarded", async () => {
    const agent = new FakeAgent("anthropic", writes("a.txt", "a\n"));
    const { service, project: folder } = await setup({ anthropic: agent });
    const { id } = await until(service, service.add(folder, "Add a.txt").id, ["ready"]);
    service.setSettings(folder, { test: "true" });
    expect(() => service.removeProject(folder)).toThrow(
      "Merge or discard its task in the queue first",
    );
    await service.discard(id);
    service.removeProject(folder);
    expect(service.view().projects).toEqual([]);
    expect(service.view().settings).toEqual({});
    expect(() => service.add(folder, "More")).toThrow("isn't one of the project folders");
  });

  it("keeps the tasks of a project that isn't here on restart, and brings them back with it", async () => {
    const file = join(top, "queue.json");
    const agent = new FakeAgent(
      "anthropic",
      ({ signal }) =>
        new Promise((done) => {
          if (signal?.aborted) return done("Stopped");
          signal?.addEventListener("abort", () => done("Stopped"));
        }),
    );
    const first = await setup({ anthropic: agent }, [pass], { store: fileQueueStore(file) });
    const { id } = first.service.add(first.project, "Never finishes");
    await until(first.service, id, ["editing"]);
    const saved = () => JSON.parse(readFileSync(file, "utf8")).items.map((i: QueueItem) => i.id);
    // The next start has no project folders at all, as when a project's drive is unplugged.
    const processes = await ProcessManager.create({ projects: [] });
    const rules = new CommandRules(fileRuleStore(join(top, "rules.json")));
    await rules.load();
    const later = new QueueService({
      agents: { anthropic: new FakeAgent("anthropic", writes("b.txt", "b\n")) },
      reviewers: {
        anthropic: new ScriptedProvider("anthropic", [pass]),
        openai: new ScriptedProvider("openai", [pass]),
      },
      processes,
      rules,
      worktrees: join(top, "worktrees"),
      store: fileQueueStore(file),
      recheckMs: 50,
    });
    services.push(later);
    await later.restore();
    expect(later.view().items).toEqual([]);
    later.pause();
    await new Promise((r) => setTimeout(r, 50));
    expect(saved()).toEqual([id]);
    later.addProject(first.project);
    expect(later.get(id)?.status).toBe("queued");
    expect(later.get(id)?.note).toBe("Started again after Crosswise restarted.");
    expect(later.view().projects).toEqual([first.project]);
  });
});

/** An edit that waits until `open`, or stops when it's cut short, like a real CLI. */
function held() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  let calls = 0;
  const script: Script = async ({ cwd, signal }) => {
    calls++;
    if (calls === 1) {
      writeFileSync(join(cwd, "half.txt"), "half\n");
      await new Promise<void>((resolve, reject) => {
        void opened.then(resolve);
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    writeFileSync(join(cwd, "done.txt"), `try ${calls}\n`);
    return `Wrote done.txt, try ${calls}.`;
  };
  return { script, open: () => open() };
}

describe("adding to a task", () => {
  it("edits a task that hasn't started, and not one that has", async () => {
    const hold = held();
    const { service, project: folder } = await setup(
      { anthropic: new FakeAgent("anthropic", hold.script) },
      [pass],
    );
    service.setAtOnce(1);
    const first = service.add(folder, "First");
    const second = service.add(folder, "Second");
    await until(service, first.id, ["editing"]);
    expect(service.edit(second.id, "  Second, in blue  ").ask).toBe("Second, in blue");
    expect(() => service.edit(first.id, "Other")).toThrow(/add what changed instead/);
    expect(() => service.edit(second.id, "   ")).toThrow(/empty/);
    hold.open();
    await until(service, first.id, ["ready"]);
  });

  it("gives a waiting task what was added when it starts", async () => {
    const agent = new FakeAgent("anthropic", writes("a.txt", "a\n"));
    const { service, project: folder } = await setup({ anthropic: agent }, [pass]);
    service.pause();
    const item = service.add(folder, "Add a.txt");
    await service.addMore(item.id, "Make it say a twice");
    service.resume();
    const done = await until(service, item.id, ["ready", "parked"]);
    expect(done.status).toBe("ready");
    expect(agent.requests[0]?.prompt).toContain("Make it say a twice");
    expect(agent.requests[0]?.prompt).not.toContain("You had started");
    expect(done.more?.map((more) => more.text)).toEqual(["Make it say a twice"]);
  });

  it("stops a running edit and starts again with what was added, keeping the work so far", async () => {
    const hold = held();
    const agent = new FakeAgent("anthropic", hold.script);
    const { service, reviewers, project: folder } = await setup({ anthropic: agent }, [pass]);
    const item = service.add(folder, "Write done.txt");
    for (let i = 0; i < 200 && agent.requests.length < 1; i++)
      await new Promise((r) => setTimeout(r, 25));
    await service.addMore(item.id, "Also keep half.txt");
    const done = await until(service, item.id, ["ready", "parked"]);
    expect(done.status).toBe("ready");
    expect(agent.requests).toHaveLength(2);
    const prompt = agent.requests[1]?.prompt ?? "";
    expect(prompt).toContain("Also keep half.txt");
    expect(prompt).toContain("You had started on it");
    // The cut try doesn't count: one try, not "sent back once".
    expect(done.attempts).toHaveLength(1);
    expect(done.attempts[0]?.seen).toBe(1);
    expect(readFileSync(join(done.folder as string, "half.txt"), "utf8")).toBe("half\n");
    // The reviewer checks the change against the task and what was added.
    const reviewed = JSON.stringify(reviewers.openai.requests.at(-1));
    expect(reviewed).toContain("Also keep half.txt");
  });

  it("stops a review in progress and edits again with what was added", async () => {
    let release = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const agent = new FakeAgent("anthropic", writes("a.txt", "a\n"));
    const { service, reviewers, project: folder } = await setup({ anthropic: agent }, [pass, pass]);
    const review = reviewers.openai;
    const original = review.complete.bind(review);
    let calls = 0;
    review.complete = async (request) => {
      if (++calls === 1) await slow;
      return original(request);
    };
    const item = service.add(folder, "Add a.txt");
    await until(service, item.id, ["reviewing"]);
    await service.addMore(item.id, "Name it b.txt instead");
    release();
    const done = await until(service, item.id, ["ready", "parked"]);
    expect(done.status).toBe("ready");
    expect(agent.requests).toHaveLength(2);
    expect(agent.requests[1]?.prompt).toContain("Name it b.txt instead");
    expect(done.attempts).toHaveLength(1);
  });

  it("reopens a ready task for more, in its own folder, with two more tries", async () => {
    const agent = new FakeAgent("anthropic", ({ cwd }, call) => {
      writeFileSync(join(cwd, "a.txt"), `try ${call}\n`);
      return `Try ${call}.`;
    });
    const { service, project: folder } = await setup({ anthropic: agent }, [
      revise,
      pass,
      revise,
      pass,
    ]);
    const item = service.add(folder, "Add a.txt");
    const first = await until(service, item.id, ["ready", "parked"]);
    expect(first.status).toBe("ready");
    expect(first.attempts).toHaveLength(2);
    const reopened = await service.addMore(item.id, "Put a line at the end");
    expect(["queued", "editing"]).toContain(reopened.status);
    await until(service, item.id, ["editing", "testing", "reviewing"]);
    await expect(service.merge(item.id)).rejects.toThrow(/Only a ready task/);
    const done = await until(service, item.id, ["ready", "parked"]);
    // A fresh round: it was sent back once more and still got its second try.
    expect(done.status).toBe("ready");
    expect(done.attempts).toHaveLength(4);
    expect(done.folder).toBe(first.folder);
    expect(agent.requests[2]?.prompt).toContain("was done before");
    expect(agent.requests[2]?.prompt).toContain("Put a line at the end");
    expect((await service.merge(item.id)).status).toBe("merged");
    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("try 4\n");
  });

  it("takes one more round when something is added as the last try finishes", async () => {
    const agent = new FakeAgent("anthropic", writes("a.txt", "a\n"));
    let id = "";
    let added = false;
    const { service, project: folder } = await setup({ anthropic: agent }, [pass, pass], {
      onChange: (view) => {
        const item = view.items.find((i) => i.id === id);
        if (!added && item?.status === "ready") {
          added = true;
          void service.addMore(id, "One more thing");
        }
      },
    });
    id = service.add(folder, "Add a.txt").id;
    await until(service, id, ["editing"]);
    const done = await until(service, id, ["ready", "parked"]);
    // Wait for the extra round that picks up the late addition.
    for (let i = 0; i < 200 && agent.requests.length < 2; i++)
      await new Promise((r) => setTimeout(r, 25));
    const last = await until(service, id, ["ready", "parked"]);
    expect(done.status).toBe("ready");
    expect(agent.requests).toHaveLength(2);
    expect(agent.requests[1]?.prompt).toContain("One more thing");
    expect(last.attempts.at(-1)?.seen).toBe(1);
  });

  it("refuses additions to a merged task, and empty or too many ones", async () => {
    const agent = new FakeAgent("anthropic", writes("a.txt", "a\n"));
    const { service, project: folder } = await setup({ anthropic: agent }, [pass]);
    service.pause();
    const item = service.add(folder, "Add a.txt");
    await expect(service.addMore(item.id, "  ")).rejects.toThrow(/Say what to add/);
    for (let i = 0; i < 20; i++) await service.addMore(item.id, `Note ${i}`);
    await expect(service.addMore(item.id, "One too many")).rejects.toThrow(/at most 20/);
    service.resume();
    await until(service, item.id, ["ready"]);
    await service.merge(item.id);
    await expect(service.addMore(item.id, "More")).rejects.toThrow(/merged already/);
  });
});
