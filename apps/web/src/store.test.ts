import { describe, expect, it, vi } from "vitest";
import { createStore, initialState, isActive, reduce } from "./store";
import type { AgentEvent, QueueItem, QueueView, TaskView } from "./types";

const task = (id: string, updatedAt: number, status: TaskView["status"] = "working"): TaskView => ({
  id,
  ask: `ask ${id}`,
  status,
  doer: "anthropic",
  reviewer: "openai",
  verdicts: [],
  usage: { inputTokens: 0, outputTokens: 0 },
  createdAt: 0,
  updatedAt,
});

const base = { taskId: "t1", agentId: "t1:doer", vendor: "openai" as const, model: "m", at: 1 };

describe("reduce", () => {
  it("adds new tasks first and keeps the newest copy of each", () => {
    let state = reduce(initialState, { type: "task", task: task("a", 1) });
    state = reduce(state, { type: "task", task: task("b", 1) });
    expect(state.tasks.map((t) => t.id)).toEqual(["b", "a"]);
    state = reduce(state, { type: "task", task: task("a", 5, "done") });
    expect(state.tasks[1]?.status).toBe("done");
    const stale = reduce(state, { type: "task", task: task("a", 3, "working") });
    expect(stale).toBe(state);
  });

  it("replaces tasks and approvals on a snapshot", () => {
    const state = reduce(initialState, { type: "snapshot", tasks: [task("x", 1)], approvals: [] });
    expect(state.tasks).toHaveLength(1);
  });

  it("folds agent events into what each agent is doing now", () => {
    const events: AgentEvent[] = [
      { ...base, type: "agent.started", role: "doer" },
      { ...base, type: "agent.state", state: "thinking", label: "Thinking" },
      { ...base, type: "usage", inputTokens: 10, outputTokens: 4 },
      { ...base, type: "tool.called", tool: "list_prs", readOnly: true },
      { ...base, type: "agent.state", state: "tool", label: "list_prs" },
      { ...base, type: "usage", inputTokens: 5, outputTokens: 1 },
      { ...base, type: "agent.state", state: "thinking", label: "Thinking" },
    ];
    const state = events.reduce((s, event) => reduce(s, { type: "agent", event }), initialState);
    const agent = state.agents["t1:doer"];
    expect(agent).toMatchObject({
      role: "doer",
      state: "thinking",
      inputTokens: 15,
      outputTokens: 5,
    });
    expect(agent?.tool).toBeUndefined();
    expect(agent && isActive(agent)).toBe(true);
  });

  it("guesses the reviewer role from the id when the start event was missed", () => {
    const state = reduce(initialState, {
      type: "agent",
      event: {
        ...base,
        agentId: "t1:reviewer",
        type: "review.verdict",
        verdict: "pass",
        issueCount: 0,
      },
    });
    expect(state.agents["t1:reviewer"]).toMatchObject({ role: "reviewer", lastVerdict: "pass" });
  });

  it("marks an agent waiting when it asks for approval", () => {
    const state = reduce(initialState, {
      type: "agent",
      event: { ...base, type: "approval.requested", approvalId: "ap" },
    });
    expect(state.agents["t1:doer"]?.state).toBe("waiting");
  });
});

describe("reduce: keeping live agents honest", () => {
  const withAgent = () =>
    reduce(reduce(initialState, { type: "task", task: task("t1", 1) }), {
      type: "agent",
      event: { ...base, type: "agent.started", role: "doer" },
    });

  it("forgets every agent after a gap in the stream", () => {
    expect(Object.keys(reduce(withAgent(), { type: "gap" }).agents)).toEqual([]);
  });

  it("drops agents of tasks that finished, also through a snapshot", () => {
    const finished = reduce(withAgent(), { type: "task", task: task("t1", 2, "done") });
    expect(finished.agents).toEqual({});
    const snap = reduce(withAgent(), {
      type: "snapshot",
      tasks: [task("t1", 3, "cancelled")],
      approvals: [],
    });
    expect(snap.agents).toEqual({});
    const still = reduce(withAgent(), {
      type: "snapshot",
      tasks: [task("t1", 3, "needs_you")],
      approvals: [],
    });
    expect(Object.keys(still.agents)).toEqual(["t1:doer"]);
  });

  it("keeps agents of a running queued task until it leaves the running stages", () => {
    const queue = (status: QueueItem["status"]): QueueView => ({
      items: [
        {
          id: "q1",
          project: "/app",
          ask: "Fix it",
          status,
          doer: "openai",
          reviewer: "anthropic",
          sensitive: [],
          attempts: [],
          usage: { inputTokens: 0, outputTokens: 0 },
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      settings: {},
      paused: false,
      runTokens: 0,
      projects: ["/app"],
      doers: ["openai"],
      limits: { taskTokens: 1, runTokens: 1 },
      atOnce: 3,
      maxAtOnce: 5,
    });
    let state = reduce(initialState, { type: "queue", queue: queue("editing") });
    state = reduce(state, {
      type: "agent",
      event: { ...base, taskId: "q1", agentId: "q1:doer", type: "agent.started", role: "doer" },
    });
    // A chat task finishing, or a fresh snapshot, must not drop the queue's agent.
    state = reduce(state, { type: "task", task: task("t1", 1, "done") });
    state = reduce(state, { type: "snapshot", tasks: [], approvals: [] });
    expect(Object.keys(state.agents)).toEqual(["q1:doer"]);
    expect(state.queue?.items[0]?.status).toBe("editing");
    state = reduce(state, { type: "queue", queue: queue("ready") });
    expect(state.agents).toEqual({});
  });

  it("asks for the token on a 401, counts refusals and clears that once connected", () => {
    const locked = reduce(initialState, { type: "auth-required" });
    expect(locked).toMatchObject({ authRequired: true, connected: false, authFailures: 1 });
    expect(reduce(locked, { type: "auth-required" }).authFailures).toBe(2);
    expect(reduce(initialState, { type: "forbidden" })).toMatchObject({ forbidden: true });
    expect(reduce(locked, { type: "connection", connected: true })).toMatchObject({
      authRequired: false,
      connected: true,
    });
    expect(reduce(initialState, { type: "connection", connected: false })).toBe(initialState);
  });
});

describe("createStore", () => {
  it("keeps each project's git status by folder, replacing the last read", () => {
    let state = reduce(initialState, {
      type: "project-git",
      git: [
        { folder: "/a", branch: "main", uncommitted: 1, origin: true },
        { folder: "/b", uncommitted: 0, origin: false },
      ],
    });
    expect(Object.keys(state.projectGit)).toEqual(["/a", "/b"]);
    state = reduce(state, {
      type: "project-git",
      git: [{ folder: "/a", branch: "main", uncommitted: 0, unpushed: 2, origin: true }],
    });
    expect(state.projectGit).toEqual({
      "/a": { folder: "/a", branch: "main", uncommitted: 0, unpushed: 2, origin: true },
    });
  });

  it("notifies listeners only when the state changes", () => {
    const store = createStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.dispatch({ type: "connection", connected: true });
    store.dispatch({ type: "task", task: task("a", 1) });
    store.dispatch({ type: "task", task: task("a", 0) });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
