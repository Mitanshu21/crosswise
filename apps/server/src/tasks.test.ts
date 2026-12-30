import { EventBus, type Tool } from "@crosswise/core";
import { ScriptedToolProvider } from "@crosswise/core/testing";
import { describe, expect, it, vi } from "vitest";
import { type TaskChange, TaskService } from "./tasks.js";

const pass = JSON.stringify({ verdict: "pass", issues: [], confidence: 0.9 });
const revise = JSON.stringify({
  verdict: "revise",
  issues: [{ claim: "x", problem: "wrong", evidence: "y" }],
  confidence: 0.6,
});

const send: Tool = {
  name: "send",
  description: "Sends a message",
  inputSchema: { type: "object" },
  readOnly: false,
  run: async () => "sent",
};

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 2));
  if (!check()) throw new Error("condition never met");
};

function service(
  claude: ConstructorParameters<typeof ScriptedToolProvider>,
  gpt: ConstructorParameters<typeof ScriptedToolProvider>,
  extra: Partial<ConstructorParameters<typeof TaskService>[0]> = {},
) {
  let id = 0;
  const changes: TaskChange[] = [];
  const tasks = new TaskService({
    bus: new EventBus(),
    providers: {
      anthropic: new ScriptedToolProvider(...claude),
      openai: new ScriptedToolProvider(...gpt),
    },
    newId: () => `id${++id}`,
    onChange: (change) => changes.push(change),
    ...extra,
  });
  return { tasks, changes };
}

describe("TaskService", () => {
  it("runs the doer, cross-checks with the other vendor and marks the task done", async () => {
    const { tasks, changes } = service(["anthropic", [{ text: "Answer" }]], ["openai", [], [pass]]);
    const created = tasks.create("  What is up?  ");
    expect(created).toMatchObject({ ask: "What is up?", status: "working", doer: "anthropic" });
    await tasks.idle();
    expect(tasks.get(created.id)).toMatchObject({
      status: "done",
      result: "Answer",
      reviewer: "openai",
      usage: { inputTokens: 20, outputTokens: 10 },
    });
    const last = changes.at(-1);
    expect(last?.kind === "task" && last.task.status).toBe("done");
  });

  it("alternates the doer between vendors unless one is asked for", () => {
    const { tasks } = service(["anthropic", []], ["openai", []]);
    expect(tasks.create("a").doer).toBe("anthropic");
    expect(tasks.create("b").doer).toBe("openai");
    expect(tasks.create("c", "openai").doer).toBe("openai");
    expect(tasks.create("d").doer).toBe("anthropic");
  });

  it("keeps both versions when the reviewer still disagrees", async () => {
    // The doer's revision is a plain completion on the doer's own provider.
    const { tasks } = service(
      ["anthropic", [{ text: "v1" }], ["v2"]],
      ["openai", [], [revise, revise]],
    );
    const task = tasks.create("q");
    await tasks.idle();
    expect(tasks.get(task.id)).toMatchObject({ status: "disputed", result: "v2", original: "v1" });
    expect(tasks.get(task.id)?.verdicts).toHaveLength(2);
  });

  it("reviews a write, waits for the person and resumes after approval", async () => {
    const { tasks } = service(
      [
        "anthropic",
        [{ toolCalls: [{ id: "c1", name: "send", input: { to: "sam" } }] }, { text: "Sent" }],
      ],
      ["openai", [], [revise, pass]],
      { tools: [send] },
    );
    const task = tasks.create("Tell Sam");
    await until(() => tasks.approvals().length === 1);
    const [approval] = tasks.approvals();
    expect(approval).toMatchObject({ taskId: task.id, tool: "send", input: { to: "sam" } });
    expect(approval?.verdict?.verdict).toBe("revise");
    expect(tasks.get(task.id)?.status).toBe("needs_you");
    expect(tasks.answer(approval?.id ?? "", true)).toBe(true);
    expect(tasks.answer(approval?.id ?? "", true)).toBe(false);
    await tasks.idle();
    expect(tasks.get(task.id)).toMatchObject({ status: "done", result: "Sent" });
  });

  it("cancels a task waiting for approval and clears its approval", async () => {
    const { tasks } = service(
      ["anthropic", [{ toolCalls: [{ id: "c1", name: "send", input: {} }] }]],
      ["openai", [], [pass]],
      { tools: [send] },
    );
    const task = tasks.create("Tell Sam");
    await until(() => tasks.approvals().length === 1);
    expect(tasks.cancel(task.id)).toBe(true);
    await tasks.idle();
    expect(tasks.get(task.id)?.status).toBe("cancelled");
    expect(tasks.approvals()).toEqual([]);
    expect(tasks.cancel(task.id)).toBe(false);
    const approvalId = "gone";
    expect(tasks.answer(approvalId, true)).toBe(false);
  });

  it("still asks the person when the review of an action fails, and says so", async () => {
    const { tasks } = service(
      ["anthropic", [{ toolCalls: [{ id: "c1", name: "send", input: {} }] }, { text: "Sent" }]],
      ["openai", [], ["not json", "still not json", pass]],
      { tools: [send] },
    );
    const task = tasks.create("Tell Sam");
    await until(() => tasks.approvals().length === 1);
    const [approval] = tasks.approvals();
    expect(approval?.verdict).toBeNull();
    expect(approval?.reviewError).toMatch(/valid verdict/);
    tasks.answer(approval?.id ?? "", false);
    await tasks.idle();
    expect(tasks.get(task.id)?.status).toBe("done");
  });

  it("keeps running when a change listener throws", async () => {
    const { tasks } = service(["anthropic", [{ text: "A" }]], ["openai", [], [pass]], {
      onChange: () => {
        throw new Error("listener down");
      },
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const task = tasks.create("q");
    await tasks.idle();
    expect(tasks.get(task.id)?.status).toBe("done");
    log.mockRestore();
  });

  it("forgets the oldest finished tasks past the limit", async () => {
    const { tasks } = service(
      ["anthropic", [{ text: "1" }, { text: "2" }, { text: "3" }]],
      ["openai", [], [pass, pass, pass]],
      { maxTasks: 2 },
    );
    const first = tasks.create("a", "anthropic");
    await tasks.idle();
    tasks.create("b", "anthropic");
    await tasks.idle();
    tasks.create("c", "anthropic");
    await tasks.idle();
    expect(tasks.get(first.id)).toBeUndefined();
    expect(tasks.list().map((t) => t.ask)).toEqual(["c", "b"]);
  });

  it("marks a task failed with the error message", async () => {
    const { tasks } = service(["anthropic", []], ["openai", []]);
    const task = tasks.create("q");
    await tasks.idle();
    expect(tasks.get(task.id)).toMatchObject({
      status: "failed",
      error: "anthropic: no scripted turn left",
    });
  });

  it("rejects an empty ask and hands out copies", () => {
    const { tasks } = service(["anthropic", []], ["openai", []]);
    expect(() => tasks.create("   ")).toThrow(/empty/);
    const task = tasks.create("q");
    const copy = tasks.get(task.id);
    if (copy) copy.usage.inputTokens = 999;
    expect(tasks.get(task.id)?.usage.inputTokens).not.toBe(999);
  });
});

describe("TaskService cancellation races", () => {
  it("does not revive a cancelled task when a review finishes late", async () => {
    let release: (value: {
      text: string;
      usage: { inputTokens: number; outputTokens: number };
    }) => void = () => {};
    const claude = new ScriptedToolProvider("anthropic", [
      { toolCalls: [{ id: "c1", name: "send", input: {} }] },
    ]);
    const gpt = new ScriptedToolProvider("openai", []);
    // A reviewer that ignores the abort signal and answers only when released.
    gpt.complete = () => new Promise((resolve) => (release = resolve));
    const tasks = new TaskService({
      bus: new EventBus(),
      providers: { anthropic: claude, openai: gpt },
      tools: [send],
    });
    const task = tasks.create("Tell Sam", "anthropic");
    await until(() => tasks.get(task.id)?.status === "working" && release !== undefined);
    await new Promise((r) => setTimeout(r, 5));
    expect(tasks.cancel(task.id)).toBe(true);
    release({ text: pass, usage: { inputTokens: 1, outputTokens: 1 } });
    await tasks.idle();
    expect(tasks.get(task.id)?.status).toBe("cancelled");
    expect(tasks.approvals()).toEqual([]);
    expect(tasks.cancel(task.id)).toBe(false);
  });
});
