import type { State } from "./store";
import type { ApprovalView, QueueItem, QueueStatus } from "./types";

/** The queue's task states, grouped the way the project page and Home show them. */
export const QUEUE_RUNNING: ReadonlySet<QueueStatus> = new Set(["editing", "testing", "reviewing"]);
export const QUEUE_NEEDS_YOU: ReadonlySet<QueueStatus> = new Set(["ready", "parked", "blocked"]);

export const queueLabel: Record<QueueStatus, string> = {
  queued: "Up next",
  blocked: "Waiting on you",
  editing: "Editing",
  testing: "Testing",
  reviewing: "Reviewing",
  ready: "Ready to merge",
  parked: "Parked",
  cancelled: "Cancelled",
  merged: "Merged",
  pushed: "Pushed",
};

const files = (n: number) => `${n} uncommitted ${n === 1 ? "file" : "files"}`;

/**
 * The pill on a task's row: for a task that waits or stopped, what it waits on or why it stopped,
 * never a bare "Waiting on you".
 */
export function queuePill(item: QueueItem): string {
  if (item.status === "blocked" && item.wait) {
    return {
      uncommitted: "Uncommitted files",
      "no-commits": "No commits yet",
      "no-branch": "No branch",
    }[item.wait.kind];
  }
  if (item.status === "parked" && item.stop) {
    return {
      "no-changes": "No changes",
      "still-wrong": "Still wrong",
      setup: "Setup failed",
      limit: "Limit reached",
      error: "Stopped",
    }[item.stop];
  }
  return queueLabel[item.status];
}

/** The line under a waiting or stopped task's title: the reason, then what to do, in a few words. */
export function queueReason(item: QueueItem): string | undefined {
  const firstLine = item.note?.split("\n").find(Boolean);
  if (item.status === "blocked") {
    const { wait } = item;
    if (wait?.kind === "uncommitted") {
      return wait.changing
        ? `${files(wait.count)}, still changing: another app may be editing`
        : `${files(wait.count)}: commit ${wait.count === 1 ? "it" : "them"}, or start from the last commit`;
    }
    if (wait?.kind === "no-commits") return "Make a first commit, and it starts";
    if (wait?.kind === "no-branch") return "Check out a branch, and it starts";
    return firstLine;
  }
  if (item.status === "parked") {
    if (item.stop === "no-changes") return "It made no changes. To ask about the code, use Chat";
    if (item.stop === "still-wrong") return "Still not right after one send-back";
    if (item.stop === "setup") return "The setup command failed: check Project settings";
    if (item.stop === "limit") return "It spent its token limit";
    return firstLine;
  }
  return undefined;
}

export type ProjectState = "needs" | "working" | "idle" | "missing";

/** The dot's look for each state, the same in the sidebar and on Home. */
export const projectDot: Record<ProjectState, string> = {
  needs: "bg-amber-400",
  working: "animate-pulse bg-sky-400 motion-reduce:animate-none",
  idle: "bg-zinc-300 dark:bg-zinc-600",
  missing: "border border-zinc-400 bg-transparent dark:border-zinc-500",
};

/** One thing that waits on the person: a chat's approval, or a queued task to merge or look at. */
export type InboxEntry =
  | { kind: "approval"; approval: ApprovalView; title: string; at: number }
  | { kind: "queue"; item: QueueItem; at: number };

/** What waits on the person, newest first. */
export function inbox(state: {
  approvals: State["approvals"];
  queue: State["queue"] | undefined;
  tasks: State["tasks"];
}): InboxEntry[] {
  const entries: InboxEntry[] = state.approvals.map((approval) => ({
    kind: "approval",
    approval,
    title: state.tasks.find((t) => t.id === approval.taskId)?.ask ?? "A chat",
    at: approval.createdAt,
  }));
  for (const item of state.queue?.items ?? [])
    if (QUEUE_NEEDS_YOU.has(item.status)) entries.push({ kind: "queue", item, at: item.updatedAt });
  return entries.sort((a, b) => b.at - a.at);
}

export interface ProjectCounts {
  working: number;
  needs: number;
  queued: number;
  done: number;
}

export function projectCounts(items: readonly QueueItem[], folder: string): ProjectCounts {
  const counts: ProjectCounts = { working: 0, needs: 0, queued: 0, done: 0 };
  for (const item of items) {
    if (item.project !== folder) continue;
    if (QUEUE_RUNNING.has(item.status)) counts.working++;
    else if (QUEUE_NEEDS_YOU.has(item.status)) counts.needs++;
    else if (item.status === "queued") counts.queued++;
    else counts.done++;
  }
  return counts;
}

/** The dot beside a project: what needs the person wins over work under way. */
export function projectState(counts: ProjectCounts, missing?: boolean): ProjectState {
  if (missing) return "missing";
  if (counts.needs > 0) return "needs";
  if (counts.working > 0) return "working";
  return "idle";
}

/** True when `path` is the folder or inside it. */
export const within = (path: string, folder: string) =>
  path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const QUESTION =
  /^(what|what's|whats|which|why|where|who|when|how|is|are|does|did|was|were|explain|describe|tell me|show me|list|summari[sz]e|walk me through)\b/i;
/** A polite ask to do something, like "Can you add dark mode?", is a task, not a question. */
const ASKS_TO_DO = /^((can|could|would|will) you|please|pls)\b/i;
const CHANGE_WORDS =
  /\b(add|fix|make|change|update|remove|delete|create|implement|refactor|rename|write|build|move|replace|upgrade|set up)\b/i;

/**
 * True when a queue task reads like a question about the code, which a chat answers without
 * changing files: a queued task that changes nothing just stops.
 */
export function looksLikeQuestion(text: string): boolean {
  const ask = text.trim();
  if (!ask || ASKS_TO_DO.test(ask)) return false;
  if (QUESTION.test(ask)) return true;
  return ask.endsWith("?") && !CHANGE_WORDS.test(ask);
}
