import { type AgentLive, isActive } from "../store";
import type { QueueItem, TaskView, Vendor, Verdict } from "../types";

/** What a desk's people are doing, from the task's record and its agents' events. */
export type DeskPhase = "working" | "checking" | "fixing" | "testing" | "waiting";
/** The desk light: the project's tests passed, failed, or are running. */
export type Lamp = "pass" | "fail" | "run";

export interface Desk {
  taskId: string;
  title: string;
  phase: DeskPhase;
  /** The AI at the desk, doing the task. */
  worker: Vendor;
  /** The AI standing beside it, checking the work, while it checks. */
  checker?: Vendor;
  /** The AI that checks the work when it's done; undefined when nothing checks it. */
  reviewer?: Vendor;
  lamp?: Lamp;
  /** What the last check found, when it sent the work back. */
  fixes: string[];
  /** What the busy AI says it's doing now, such as "Reading files". */
  label?: string;
  tokens: number;
  /** The task's own token limit, for a queued coding task. */
  tokenLimit?: number;
  startedAt: number;
}

/** A task that finished lately: its AI rests on the couch for a while. */
export interface Rester {
  taskId: string;
  title: string;
  vendor: Vendor;
  reviewer?: Vendor;
  /** Finished and checked, or waiting for the person to merge it. */
  outcome: "done" | "ready";
  finishedAt: number;
  tokens: number;
}

export interface Office {
  desks: Desk[];
  resting: Rester[];
}

/** How long a finished task's AI stays on the couch. */
export const REST_MS = 15 * 60_000;
export const MAX_RESTING = 3;

interface Job {
  id: string;
  title: string;
  kind: "working" | "testing" | "done" | "ready" | "gone";
  doer: Vendor;
  reviewer?: Vendor;
  verdict?: Verdict;
  tests?: boolean;
  tokens: number;
  tokenLimit?: number;
  createdAt: number;
  updatedAt: number;
}

const CHAT_KIND: { [S in TaskView["status"]]: Job["kind"] } = {
  working: "working",
  needs_you: "working",
  done: "done",
  disputed: "done",
  failed: "gone",
  cancelled: "gone",
};
const QUEUE_KIND: { [S in QueueItem["status"]]: Job["kind"] } = {
  queued: "gone",
  blocked: "gone",
  editing: "working",
  reviewing: "working",
  testing: "testing",
  ready: "ready",
  parked: "gone",
  cancelled: "gone",
  merged: "done",
  pushed: "done",
};

/** An agent waiting for the person's OK, not for the other AI. */
const asksPerson = (a: AgentLive) => a.state === "waiting" && /approval/i.test(a.label);
const used = (u: { inputTokens: number; outputTokens: number }) => u.inputTokens + u.outputTokens;
export const firstLine = (text: string) => text.split("\n")[0]?.trim() ?? "";

function records(
  tasks: readonly TaskView[],
  queue: readonly QueueItem[],
  titles: ReadonlyMap<string, string>,
  taskTokens: number | undefined,
): Map<string, Job> {
  const out = new Map<string, Job>();
  for (const t of tasks) {
    const verdict = t.verdicts.at(-1);
    out.set(t.id, {
      id: t.id,
      title: titles.get(t.id) ?? firstLine(t.ask),
      kind: CHAT_KIND[t.status],
      doer: t.doer,
      ...(t.noReview ? {} : { reviewer: t.reviewer }),
      ...(verdict ? { verdict } : {}),
      tokens: used(t.usage),
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    });
  }
  for (const q of queue) {
    const last = q.attempts.at(-1);
    out.set(q.id, {
      id: q.id,
      title: firstLine(q.ask),
      kind: QUEUE_KIND[q.status],
      doer: q.doer,
      ...(q.noReview ? {} : { reviewer: q.reviewer }),
      ...(last?.verdict ? { verdict: last.verdict } : {}),
      ...(last?.tests ? { tests: last.tests.ok } : {}),
      tokens: used(q.usage),
      ...(taskTokens ? { tokenLimit: taskTokens } : {}),
      createdAt: q.createdAt,
      updatedAt: q.updatedAt,
    });
  }
  return out;
}

/**
 * Turns tasks and agent events into the office: one desk per running task, oldest first so
 * desks keep their place, and the AIs of tasks that finished lately resting on the couch.
 */
export function office(input: {
  agents: Readonly<Record<string, AgentLive>>;
  tasks: readonly TaskView[];
  queue?: readonly QueueItem[];
  taskTokens?: number;
  titles?: ReadonlyMap<string, string>;
  now: number;
}): Office {
  const recs = records(input.tasks, input.queue ?? [], input.titles ?? new Map(), input.taskTokens);
  const byTask = new Map<string, AgentLive[]>();
  for (const agent of Object.values(input.agents)) {
    const list = byTask.get(agent.taskId);
    if (list) list.push(agent);
    else byTask.set(agent.taskId, [agent]);
  }

  const desks: Desk[] = [];
  const ids = new Set([
    ...[...recs.values()]
      .filter((r) => r.kind === "working" || r.kind === "testing")
      .map((r) => r.id),
    ...[...byTask].filter(([, list]) => list.some(isActive)).map(([id]) => id),
  ]);
  for (const id of ids) {
    const rec = recs.get(id);
    if (rec && (rec.kind === "done" || rec.kind === "ready" || rec.kind === "gone")) continue;
    const agents = byTask.get(id) ?? [];
    const doer = agents.find((a) => a.role === "doer");
    const reviewerAgent = agents.find((a) => a.role === "reviewer");
    // A reviewer that sent the work back waits for the revision: it's not checking then.
    const checking =
      reviewerAgent && isActive(reviewerAgent) && reviewerAgent.state !== "waiting"
        ? reviewerAgent
        : undefined;
    const busy = agents.filter(isActive);
    const worker = doer?.vendor ?? rec?.doer ?? busy[0]?.vendor;
    if (!worker) continue;
    const sentBack =
      rec?.verdict?.verdict === "revise" ||
      (!rec?.verdict && reviewerAgent?.lastVerdict === "revise") ||
      (reviewerAgent?.state === "waiting" && !asksPerson(reviewerAgent));
    const phase: DeskPhase = busy.some(asksPerson)
      ? "waiting"
      : checking
        ? "checking"
        : rec?.kind === "testing"
          ? "testing"
          : sentBack && doer && isActive(doer)
            ? "fixing"
            : "working";
    const speaker = checking ?? busy.find((a) => a.role === "doer") ?? busy[0];
    const agentTokens = agents.reduce((n, a) => n + a.inputTokens + a.outputTokens, 0);
    const lamp: Lamp | undefined =
      rec?.kind === "testing"
        ? "run"
        : rec?.tests === undefined
          ? undefined
          : rec.tests
            ? "pass"
            : "fail";
    const reviewer = rec ? rec.reviewer : reviewerAgent?.vendor;
    desks.push({
      taskId: id,
      title: rec?.title ?? input.titles?.get(id) ?? "Task",
      phase,
      worker,
      ...(checking ? { checker: checking.vendor } : {}),
      ...(reviewer ? { reviewer } : {}),
      ...(lamp ? { lamp } : {}),
      fixes: phase === "fixing" ? (rec?.verdict?.issues ?? []).map((i) => i.problem) : [],
      ...(speaker?.label && speaker.label !== "Starting" ? { label: speaker.label } : {}),
      tokens: Math.max(rec?.tokens ?? 0, agentTokens),
      ...(rec?.tokenLimit ? { tokenLimit: rec.tokenLimit } : {}),
      startedAt: rec?.createdAt ?? Math.min(...agents.map((a) => a.updatedAt)),
    });
  }
  desks.sort((a, b) => a.startedAt - b.startedAt || a.taskId.localeCompare(b.taskId));

  const resting = [...recs.values()]
    .filter(
      (r) =>
        (r.kind === "done" || r.kind === "ready") &&
        input.now - r.updatedAt < REST_MS &&
        !ids.has(r.id),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_RESTING)
    .map(
      (r): Rester => ({
        taskId: r.id,
        title: r.title,
        vendor: r.doer,
        ...(r.reviewer ? { reviewer: r.reviewer } : {}),
        outcome: r.kind === "ready" ? "ready" : "done",
        finishedAt: r.updatedAt,
        tokens: r.tokens,
      }),
    );
  return { desks, resting };
}

const name: Record<Vendor, string> = { anthropic: "Claude", openai: "GPT" };

/** The desk's status line, as short as a sign can hold. */
export function deskStatus(desk: Desk): string {
  const w = name[desk.worker];
  switch (desk.phase) {
    case "waiting":
      return "Waiting for your OK";
    case "checking":
      return `${name[desk.checker ?? desk.worker]} is checking it`;
    case "testing":
      return "Running the tests";
    case "fixing":
      return `${w} is fixing what ${name[desk.reviewer ?? desk.worker]} found`;
    case "working":
      return `${w} is working on it`;
  }
}

const count = (n: number) => (n === 1 ? "one thing" : `${n} things`);

/** A few plain sentences on what the desk's AIs are doing, for the card that opens on a click. */
export function deskSummary(desk: Desk): string {
  const w = name[desk.worker];
  const c = desk.reviewer ? name[desk.reviewer] : undefined;
  const same = desk.reviewer === desk.worker;
  const now = desk.label ? ` Now: ${desk.label.replace(/\.$/, "")}.` : "";
  switch (desk.phase) {
    case "waiting":
      return `${w} is waiting for your OK before it goes on. Open the task to see what it wants to do.`;
    case "checking":
      return same
        ? `${w} finished a first version. A fresh ${w} is reading it to check it.${now}`
        : `${w} finished a first version. ${name[desk.checker ?? desk.worker]} is reading it to check it.${now}`;
    case "testing":
      return `${w} made the change. Crosswise is running your tests now.`;
    case "fixing": {
      const first = desk.fixes[0];
      const found = desk.fixes.length
        ? `${c ?? w} found ${count(desk.fixes.length)} to fix${first ? `: ${first.replace(/\.$/, "")}` : ""}.`
        : `${c ?? w} sent it back with something to fix.`;
      return `${found} ${w} is fixing it now.`;
    }
    case "working":
      return `${w} is on it.${now} ${
        c
          ? same
            ? `A fresh ${w} checks it when it's done.`
            : `${c} checks it when it's done.`
          : "Nothing checks it after, as you chose."
      }`;
  }
}

/** The couch sign's status line. */
export function restStatus(r: Rester, now: number): string {
  return r.outcome === "ready" ? "Ready for you to merge" : `Done ${ago(r.finishedAt, now)}`;
}

export function restSummary(r: Rester, now: number): string {
  const checked = r.reviewer
    ? `${r.reviewer === r.vendor ? `A fresh ${name[r.vendor]}` : name[r.reviewer]} checked it.`
    : "No second AI checked it.";
  return r.outcome === "ready"
    ? `${name[r.vendor]} finished ${ago(r.finishedAt, now)}. ${checked} It's ready for you to merge.`
    : `${name[r.vendor]} finished ${ago(r.finishedAt, now)}. ${checked}`;
}

/** "just now", "4 minutes ago". */
export function ago(at: number, now: number): string {
  const min = Math.floor((now - at) / 60_000);
  return min < 1 ? "just now" : min === 1 ? "a minute ago" : `${min} minutes ago`;
}

/** "412K", "1.2M". */
export function tokens(n: number): string {
  return n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
    : n >= 1000
      ? `${Math.round(n / 1000)}K`
      : String(n);
}
