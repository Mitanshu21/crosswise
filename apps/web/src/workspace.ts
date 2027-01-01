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
