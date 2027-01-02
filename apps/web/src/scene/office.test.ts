import { describe, expect, it } from "vitest";
import type { AgentLive } from "../store";
import type { QueueItem, TaskView, Verdict } from "../types";
import {
  ago,
  deskStatus,
  deskSummary,
  office,
  REST_MS,
  restStatus,
  restSummary,
  tokens,
} from "./office";
import { floorFor, MIN_DESKS } from "./officeLayout";

const NOW = 1_000_000_000;

const agent = (
  taskId: string,
  role: AgentLive["role"],
  patch: Partial<AgentLive> = {},
): AgentLive => ({
  agentId: `${taskId}:${role}`,
  taskId,
  vendor: role === "doer" ? "anthropic" : "openai",
  model: "m",
  role,
  state: "thinking",
  label: "Reading files",
  inputTokens: 100,
  outputTokens: 50,
  updatedAt: NOW - 60_000,
  ...patch,
});
const byId = (...list: AgentLive[]) => Object.fromEntries(list.map((a) => [a.agentId, a]));

const task = (id: string, patch: Partial<TaskView> = {}): TaskView => ({
  id,
  ask: `Ask ${id}\nmore`,
  status: "working",
  doer: "anthropic",
  reviewer: "openai",
  verdicts: [],
  usage: { inputTokens: 10, outputTokens: 5 },
  createdAt: NOW - 5 * 60_000,
  updatedAt: NOW - 60_000,
  ...patch,
});

const revise = (problem: string): Verdict => ({
  verdict: "revise",
  issues: [{ claim: "c", problem, evidence: "e" }],
  confidence: 0.8,
});

const item = (id: string, patch: Partial<QueueItem> = {}): QueueItem => ({
  id,
  project: "/shop",
  ask: "Fix the cart total\nwith coupons",
  status: "editing",
  doer: "anthropic",
  reviewer: "openai",
  sensitive: [],
  attempts: [],
  usage: { inputTokens: 30_000, outputTokens: 19_000 },
  createdAt: NOW - 6 * 60_000,
  updatedAt: NOW - 30_000,
  ...patch,
});

describe("office", () => {
  it("gives each running task a desk, oldest first, with its AI at work", () => {
    const o = office({
      agents: byId(agent("t2", "doer"), agent("t1", "doer", { label: "Writing" })),
      tasks: [task("t2", { createdAt: NOW - 60_000 }), task("t1")],
      now: NOW,
    });
    expect(o.desks.map((d) => d.taskId)).toEqual(["t1", "t2"]);
    const [first] = o.desks;
    expect(first).toMatchObject({
      title: "Ask t1",
      phase: "working",
      worker: "anthropic",
      reviewer: "openai",
      label: "Writing",
      fixes: [],
    });
    expect(first?.checker).toBeUndefined();
    expect(deskStatus(first as never)).toBe("Claude is working on it");
  });

  it("puts the checker beside the desk while it checks", () => {
    const o = office({
      agents: byId(agent("t1", "doer", { state: "done" }), agent("t1", "reviewer")),
      tasks: [task("t1")],
      now: NOW,
    });
    const desk = o.desks[0];
    expect(desk?.phase).toBe("checking");
    expect(desk?.checker).toBe("openai");
    expect(deskStatus(desk as never)).toBe("GPT is checking it");
    expect(deskSummary(desk as never)).toContain("GPT is reading it to check it");
  });

  it("says what the check found while the doer fixes it", () => {
    const o = office({
      agents: byId(
        agent("t1", "doer", { label: "Editing" }),
        agent("t1", "reviewer", { state: "done", lastVerdict: "revise" }),
      ),
      tasks: [task("t1", { verdicts: [revise("With a coupon, the discount comes off twice.")] })],
      now: NOW,
    });
    const desk = o.desks[0];
    expect(desk?.phase).toBe("fixing");
    expect(desk?.fixes).toEqual(["With a coupon, the discount comes off twice."]);
    expect(deskStatus(desk as never)).toBe("Claude is fixing what GPT found");
    expect(deskSummary(desk as never)).toBe(
      "GPT found one thing to fix: With a coupon, the discount comes off twice. Claude is fixing it now.",
    );
  });

  it("knows a send-back from the reviewer's event before the verdict is saved", () => {
    const o = office({
      agents: byId(
        agent("t1", "doer"),
        agent("t1", "reviewer", { state: "done", lastVerdict: "revise" }),
      ),
      tasks: [task("t1")],
      now: NOW,
    });
    expect(o.desks[0]?.phase).toBe("fixing");
    expect(deskSummary(o.desks[0] as never)).toBe(
      "GPT sent it back with something to fix. Claude is fixing it now.",
    );
  });

  it("shows the doer fixing while the reviewer waits for the revision", () => {
    const o = office({
      agents: byId(
        agent("t1", "doer", { label: "Revising result" }),
        agent("t1", "reviewer", { state: "waiting", label: "Waiting for revision" }),
      ),
      tasks: [task("t1")],
      now: NOW,
    });
    expect(o.desks[0]).toMatchObject({ phase: "fixing", label: "Revising result" });
    expect(o.desks[0]?.checker).toBeUndefined();
  });

  it("waits for the person when an agent asks for an OK", () => {
    const o = office({
      agents: byId(
        agent("t1", "doer", { state: "waiting", label: "Waiting for approval: run_command" }),
      ),
      tasks: [task("t1", { status: "needs_you" })],
      now: NOW,
    });
    expect(deskStatus(o.desks[0] as never)).toBe("Waiting for your OK");
  });

  it("lights the desk lamp from the queued task's tests", () => {
    const testing = office({
      agents: {},
      tasks: [],
      queue: [item("q1", { status: "testing" })],
      taskTokens: 80_000,
      now: NOW,
    }).desks[0];
    expect(testing).toMatchObject({
      phase: "testing",
      lamp: "run",
      tokens: 49_000,
      tokenLimit: 80_000,
    });
    expect(deskStatus(testing as never)).toBe("Running the tests");

    const reviewing = office({
      agents: byId(agent("q1", "reviewer")),
      tasks: [],
      queue: [
        item("q1", {
          status: "reviewing",
          attempts: [{ tests: { ok: true, output: "" }, refused: [], declined: [] }],
        }),
      ],
      now: NOW,
    }).desks[0];
    expect(reviewing).toMatchObject({
      phase: "checking",
      lamp: "pass",
      title: "Fix the cart total",
    });

    const failed = office({
      agents: byId(agent("q1", "doer")),
      tasks: [],
      queue: [
        item("q1", { attempts: [{ tests: { ok: false, output: "" }, refused: [], declined: [] }] }),
      ],
      now: NOW,
    }).desks[0];
    expect(failed?.lamp).toBe("fail");
  });

  it("leaves the lamp off when nothing tested the work", () => {
    const o = office({ agents: byId(agent("t1", "doer")), tasks: [task("t1")], now: NOW });
    expect(o.desks[0]?.lamp).toBeUndefined();
  });

  it("names a fresh session of the same AI when it checks its own work", () => {
    const o = office({
      agents: byId(
        agent("t1", "doer", { state: "done" }),
        agent("t1", "reviewer", { vendor: "anthropic" }),
      ),
      tasks: [task("t1", { reviewer: "anthropic" })],
      now: NOW,
    });
    expect(deskSummary(o.desks[0] as never)).toContain("A fresh Claude is reading it");
  });

  it("says nothing checks the work when the person chose no review", () => {
    const o = office({
      agents: byId(agent("t1", "doer")),
      tasks: [task("t1", { noReview: true })],
      now: NOW,
    });
    expect(o.desks[0]?.reviewer).toBeUndefined();
    expect(deskSummary(o.desks[0] as never)).toContain("Nothing checks it after, as you chose.");
  });

  it("shows agents even before their task's record arrives", () => {
    const o = office({ agents: byId(agent("x", "doer")), tasks: [], now: NOW });
    expect(o.desks).toHaveLength(1);
    expect(o.desks[0]).toMatchObject({ title: "Task", worker: "anthropic" });
  });

  it("sends the AIs of lately finished tasks to the couch, newest first, three at most", () => {
    const done = (id: string, ago: number, patch: Partial<TaskView> = {}) =>
      task(id, { status: "done", updatedAt: NOW - ago, ...patch });
    const o = office({
      agents: {},
      tasks: [
        done("a", 60_000),
        done("b", 2 * 60_000, { doer: "openai", reviewer: "anthropic" }),
        done("c", 3 * 60_000),
        done("d", 4 * 60_000),
        done("old", REST_MS + 1),
        task("gone", { status: "failed", updatedAt: NOW }),
      ],
      queue: [item("q", { status: "ready", updatedAt: NOW - 10_000 })],
      now: NOW,
    });
    expect(o.desks).toEqual([]);
    expect(o.resting.map((r) => r.taskId)).toEqual(["q", "a", "b"]);
    expect(restStatus(o.resting[0] as never, NOW)).toBe("Ready for you to merge");
    expect(restStatus(o.resting[1] as never, NOW)).toBe("Done a minute ago");
    expect(restSummary(o.resting[2] as never, NOW)).toBe(
      "GPT finished 2 minutes ago. Claude checked it.",
    );
  });

  it("says when no second AI checked finished work", () => {
    const o = office({
      agents: {},
      tasks: [task("a", { status: "done", noReview: true, updatedAt: NOW - 10_000 })],
      now: NOW,
    });
    expect(restSummary(o.resting[0] as never, NOW)).toBe(
      "Claude finished just now. No second AI checked it.",
    );
  });
});

describe("words", () => {
  it("says times and tokens the short way", () => {
    expect(ago(NOW - 10_000, NOW)).toBe("just now");
    expect(ago(NOW - 61_000, NOW)).toBe("a minute ago");
    expect(ago(NOW - 5 * 60_000, NOW)).toBe("5 minutes ago");
    expect(tokens(950)).toBe("950");
    expect(tokens(49_400)).toBe("49K");
    expect(tokens(1_200_000)).toBe("1.2M");
    expect(tokens(2_000_000)).toBe("2M");
  });
});

describe("floorFor", () => {
  it("always has a few desks, and keeps each desk where it was as tasks are added", () => {
    expect(floorFor(0).desks).toHaveLength(MIN_DESKS);
    const four = floorFor(4);
    const five = floorFor(5);
    expect(five.desks.slice(0, 4)).toEqual(four.desks);
    expect(floorFor(12).desks).toHaveLength(12);
  });

  it("puts the couch in front of every desk, inside the room", () => {
    for (const n of [0, 3, 7, 20]) {
      const f = floorFor(n);
      const lastRow = Math.max(...f.desks.map((d) => d.z));
      expect(f.couch.z).toBeGreaterThan(lastRow + 1.5);
      expect(f.couch.z).toBeLessThan(f.maxZ);
      expect(Math.max(...f.desks.map((d) => d.x)) + 1.6).toBeLessThan(f.maxX);
    }
  });
});
