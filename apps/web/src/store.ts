import type { ProcessView } from "./api";
import type {
  AgentEvent,
  ApprovalView,
  ProjectGit,
  ProjectInfo,
  QueueView,
  TaskView,
  Vendor,
} from "./types";

export type AgentLiveState = "thinking" | "tool" | "waiting" | "done" | "error";

/** What one agent is doing right now, folded from its events. */
export interface AgentLive {
  agentId: string;
  taskId: string;
  vendor: Vendor;
  model: string;
  role: "doer" | "reviewer";
  state: AgentLiveState;
  label: string;
  tool?: string;
  lastVerdict?: "pass" | "revise" | "fail";
  inputTokens: number;
  outputTokens: number;
  updatedAt: number;
}

export interface State {
  connected: boolean;
  /** The server answered 401: the person needs to enter the access token. */
  authRequired: boolean;
  /** How many times the server has refused the token, so the prompt can say a retry failed. */
  authFailures: number;
  /** The server answered 403: it doesn't accept this address as its host or origin. */
  forbidden: boolean;
  /** Newest first. */
  tasks: TaskView[];
  approvals: ApprovalView[];
  agents: Record<string, AgentLive>;
  /** Commands agents started, running first. */
  processes: ProcessView[];
  /** The task queue, when the server has one. */
  queue?: QueueView;
  /** The project folders, when the server has any or can add them. */
  projects: ProjectInfo[];
  /** Each project's branch and what isn't committed or pushed, read now and then. */
  projectGit: Record<string, ProjectGit>;
}

export type Action =
  | { type: "connection"; connected: boolean }
  | { type: "auth-required" }
  | { type: "forbidden" }
  | { type: "gap" }
  | {
      type: "snapshot";
      tasks: TaskView[];
      approvals: ApprovalView[];
      processes?: ProcessView[];
      queue?: QueueView;
      projects?: ProjectInfo[];
    }
  | { type: "processes"; processes: ProcessView[] }
  | { type: "projects"; projects: ProjectInfo[] }
  | { type: "project-git"; git: ProjectGit[] }
  | { type: "queue"; queue: QueueView }
  | { type: "task"; task: TaskView }
  | { type: "approvals"; approvals: ApprovalView[] }
  | { type: "agent"; event: AgentEvent };

export const initialState: State = {
  connected: false,
  authRequired: false,
  authFailures: 0,
  forbidden: false,
  tasks: [],
  approvals: [],
  agents: {},
  processes: [],
  projects: [],
  projectGit: {},
};

const running = (task: TaskView) => task.status === "working" || task.status === "needs_you";

const QUEUE_RUNNING = new Set(["editing", "testing", "reviewing"]);

/** Keeps only agents whose task or queued task is still running, so a lost "done" event can't strand one. */
function pruneAgents(
  agents: State["agents"],
  tasks: readonly TaskView[],
  queue: QueueView | undefined,
): State["agents"] {
  const live = new Set(tasks.filter(running).map((t) => t.id));
  for (const item of queue?.items ?? []) if (QUEUE_RUNNING.has(item.status)) live.add(item.id);
  return Object.fromEntries(Object.entries(agents).filter(([, agent]) => live.has(agent.taskId)));
}

export function reduce(state: State, action: Action): State {
  switch (action.type) {
    case "connection":
      if (action.connected) {
        if (state.connected && !state.authRequired && !state.forbidden) return state;
        return { ...state, connected: true, authRequired: false, forbidden: false };
      }
      return state.connected ? { ...state, connected: false } : state;
    case "auth-required":
      return {
        ...state,
        connected: false,
        authRequired: true,
        authFailures: state.authFailures + 1,
      };
    case "forbidden":
      return state.forbidden ? state : { ...state, connected: false, forbidden: true };
    case "gap":
      // Events were missed; what each agent is doing can no longer be trusted.
      return { ...state, agents: {} };
    case "snapshot": {
      const queue = action.queue ?? state.queue;
      return {
        ...state,
        tasks: action.tasks,
        approvals: action.approvals,
        agents: pruneAgents(state.agents, action.tasks, queue),
        processes: action.processes ?? state.processes,
        projects: action.projects ?? state.projects,
        ...(queue ? { queue } : {}),
      };
    }
    case "processes":
      return { ...state, processes: action.processes };
    case "projects":
      return { ...state, projects: action.projects };
    case "project-git":
      return {
        ...state,
        projectGit: Object.fromEntries(action.git.map((git) => [git.folder, git])),
      };
    case "queue":
      return {
        ...state,
        queue: action.queue,
        agents: pruneAgents(state.agents, state.tasks, action.queue),
      };
    case "task": {
      const at = state.tasks.findIndex((t) => t.id === action.task.id);
      if (at === -1) return { ...state, tasks: [action.task, ...state.tasks] };
      // Changes can arrive out of order across a reconnect; keep the newest.
      if ((state.tasks[at]?.updatedAt ?? 0) > action.task.updatedAt) return state;
      const tasks = state.tasks.slice();
      tasks[at] = action.task;
      const agents = running(action.task)
        ? state.agents
        : pruneAgents(state.agents, tasks, state.queue);
      return { ...state, tasks, agents };
    }
    case "approvals":
      return { ...state, approvals: action.approvals };
    case "agent": {
      const agent = foldAgent(state.agents[action.event.agentId], action.event);
      return agent ? { ...state, agents: { ...state.agents, [agent.agentId]: agent } } : state;
    }
  }
}

function foldAgent(current: AgentLive | undefined, event: AgentEvent): AgentLive | undefined {
  const base: AgentLive = current ?? {
    agentId: event.agentId,
    taskId: event.taskId,
    vendor: event.vendor,
    model: event.model,
    role: event.agentId.endsWith(":reviewer") ? "reviewer" : "doer",
    state: "thinking",
    label: "Starting",
    inputTokens: 0,
    outputTokens: 0,
    updatedAt: event.at,
  };
  const next: AgentLive = { ...base, updatedAt: Math.max(base.updatedAt, event.at) };
  switch (event.type) {
    case "agent.started":
      return { ...next, role: event.role };
    case "agent.state": {
      const { tool: _tool, ...rest } = next;
      return event.state === "tool"
        ? { ...next, state: "tool", label: event.label, tool: event.label }
        : { ...rest, state: event.state, label: event.label };
    }
    case "tool.called":
      return { ...next, tool: event.tool };
    case "usage":
      return {
        ...next,
        inputTokens: next.inputTokens + event.inputTokens,
        outputTokens: next.outputTokens + event.outputTokens,
      };
    case "review.verdict":
      return { ...next, lastVerdict: event.verdict };
    case "approval.requested":
      return { ...next, state: "waiting", label: "Waiting for your approval" };
    case "approval.resolved":
      return next;
  }
}

export const isActive = (agent: AgentLive) => agent.state !== "done" && agent.state !== "error";

/** A minimal external store for useSyncExternalStore. */
export function createStore(reducer = reduce, start = initialState) {
  let state = start;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    dispatch(action: Action) {
      const next = reducer(state, action);
      if (next === state) return;
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type Store = ReturnType<typeof createStore>;
