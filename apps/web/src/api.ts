import type { Store } from "./store";
import type {
  AgentEvent,
  AiChoice,
  AiView,
  ApprovalView,
  PhoneStatus,
  ProjectChanges,
  ProjectGit,
  ProjectInfo,
  ProjectSettings,
  QueueGit,
  QueueItem,
  QueueView,
  ReviewChoice,
  TaskChange,
  TaskView,
  Vendor,
} from "./types";

const TOKEN_KEY = "crosswise.token";

/**
 * True on a Tailscale address, 100.64.0.0/10. That link has no certificate, so with Tailscale off
 * another network could answer there; a token kept for this tab only is never left for it to read.
 */
export const onTailnetAddress = (hostname = location.hostname): boolean =>
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(hostname);

const tokenStore = (hostname?: string) =>
  onTailnetAddress(hostname) ? sessionStorage : localStorage;
const token = () => tokenStore().getItem(TOKEN_KEY) ?? "";

/** Kept in the browser; sent as a header, and in the URL for the stream only (EventSource can't send headers). */
export const saveToken = (value: string, hostname?: string) =>
  tokenStore(hostname).setItem(TOKEN_KEY, value.trim());

/**
 * A link from the phone guide's QR code ends in `#token=…`. The token is kept as if typed, then
 * taken out of the address, so it isn't left in the history or shown. Part of a URL after # is
 * never sent to a server.
 */
export function takeTokenFromLink(): void {
  const match = /^#token=([A-Za-z0-9._~-]{1,512})$/.exec(location.hash);
  if (!match?.[1]) return;
  saveToken(decodeURIComponent(match[1]));
  history.replaceState(null, "", `${location.pathname}${location.search}#/`);
}

/** The token this browser holds, for the phone guide's QR code; empty when there's none. */
export const heldToken = (): string => token();

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set("content-type", "application/json");
  const auth = token();
  if (auth) headers.set("authorization", `Bearer ${auth}`);
  const response = await fetch(`/api${path}`, { ...init, headers });
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) {
    throw new ApiError(response.status, body.error ?? `Request failed (${response.status})`, body);
  }
  return body as T;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: unknown,
  ) {
    super(message);
  }
}

export interface NotesView {
  text: string;
  updatedAt: number;
}

export interface Features {
  github: boolean;
  /** The AIs set up. With one, it reviews its own work in a fresh session. */
  models?: Vendor[];
  brief: { at: string; timeZone: string } | null;
  /** The normal link through Tailscale, and the address the fallback link uses, when it's on. */
  tailnet?: { url: string; ip?: string };
  /** The folders commands run in, when commands are on. */
  projects?: string[];
  /** True when the task queue is on. */
  queue?: boolean;
  /** True when devices can get notifications. */
  push?: boolean;
  /** True when project folders can be added and removed in the app. */
  addProjects?: boolean;
  /** Where the dev server preview listens, and Crosswise's own ports it never shows. */
  preview?: {
    port: number;
    reserved: number[];
    /** The preview's port through `tailscale serve`, for these tailnet host names. */
    tailnet?: { hosts: string[]; port: number };
  };
}

/** The preview's origin as this page reaches it: through Tailscale, or its own local port. */
export function previewOrigin(
  preview: NonNullable<Features["preview"]>,
  at: Pick<Location, "protocol" | "hostname"> = location,
): string {
  // A browser gives an IPv6 host name in brackets already.
  const host =
    at.hostname.includes(":") && !at.hostname.startsWith("[") ? `[${at.hostname}]` : at.hostname;
  if (preview.tailnet?.hosts.includes(at.hostname.toLowerCase())) {
    return `https://${host}:${preview.tailnet.port}`;
  }
  return `http://${host}:${preview.port}`;
}

/** A command an agent started, as the server lists it. */
export interface ProcessView {
  id: string;
  command: string;
  cwd: string;
  taskId?: string;
  status: "running" | "exited";
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  endedAt?: number;
  /** Local web addresses it printed while running, by port. */
  ports: number[];
}

/** What a device is told about. */
export interface PushKinds {
  needsYou: boolean;
  ready: boolean;
  stopped: boolean;
}

/** A device that gets notifications. */
export interface PushDevice {
  id: string;
  name: string;
  kinds: PushKinds;
  addedAt: number;
  /** Why the last notification to it couldn't be sent. */
  lastError?: string;
}

export interface CommandRule {
  id: string;
  tool: string;
  /** A project folder, or * for every project. */
  cwd: string;
  command: string;
  /** Set when `command` ends in * and covers plain words after it. */
  pattern?: true;
  createdAt: number;
}

/** How a standing yes covers commands: this one or its pattern, in this project or all. */
export interface RememberHow {
  pattern: boolean;
  everywhere: boolean;
}

export const api = {
  health: () => request<{ ok: true; features?: Features }>("/health"),
  phone: () => request<PhoneStatus>("/phone"),
  /** Turns phone access on or off; Crosswise restarts, and a new token comes back to keep. */
  phoneAccess: (on: boolean, port?: number) =>
    request<{ restarting: true; token?: string }>("/phone/access", {
      method: "POST",
      body: JSON.stringify({ on, ...(port ? { port } : {}) }),
    }),
  /** Which AIs Crosswise uses, each checked now; `here` is true on the computer that runs it. */
  ai: () => request<AiView & { here: boolean }>("/ai"),
  saveAi: (choice: AiChoice) =>
    request<AiView & { here: boolean }>("/ai", { method: "PUT", body: JSON.stringify(choice) }),
  /** Crosswise stops and `pnpm start` runs it again; the page waits for it with waitForRestart. */
  restart: () => request<{ restarting: true }>("/restart", { method: "POST" }),
  startBrief: () => request<TaskView>("/brief", { method: "POST" }),
  getNotes: () => request<NotesView>("/notes"),
  /** Refused with a 409 ApiError when the notes changed after `baseUpdatedAt`. */
  saveNotes: (text: string, baseUpdatedAt: number) =>
    request<NotesView>("/notes", { method: "PUT", body: JSON.stringify({ text, baseUpdatedAt }) }),
  createTask: (ask: string, doer?: Vendor, project?: string, review?: ReviewChoice) =>
    request<TaskView>("/tasks", {
      method: "POST",
      body: JSON.stringify({ ask, doer, project, review }),
    }),
  /** Has an AI review an answer that wasn't reviewed; the result comes on the live stream. */
  checkTask: (id: string) =>
    request<{ ok: true }>(`/tasks/${encodeURIComponent(id)}/check`, { method: "POST" }),
  cancelTask: (id: string) =>
    request<{ ok: true }>(`/tasks/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  /** With `remember`, a yes also allows the command, or its pattern, from now on. */
  answer: (id: string, approved: boolean, remember: false | RememberHow = false) =>
    request<{ ok: true }>(`/approvals/${encodeURIComponent(id)}`, {
      method: "POST",
      body: JSON.stringify(remember ? { approved, remember } : { approved }),
    }),
  stopProcess: (id: string) =>
    request<ProcessView>(`/processes/${encodeURIComponent(id)}/stop`, { method: "POST" }),
  /** Shows the dev server on `port`; the ticket, when given, lets this browser in. */
  previewPort: (port: number) =>
    request<{ port: number; ticket?: string }>("/preview", {
      method: "POST",
      body: JSON.stringify({ port }),
    }),
  commandRules: () => request<CommandRule[]>("/command-rules"),
  push: {
    get: () => request<{ key: string; devices: PushDevice[] }>("/push"),
    add: (subscription: PushSubscriptionJSON, name: string, kinds: PushKinds) =>
      request<PushDevice>("/push/devices", {
        method: "PUT",
        body: JSON.stringify({ subscription, name, kinds }),
      }),
    remove: (id: string) =>
      request<{ ok: true }>(`/push/devices/${encodeURIComponent(id)}`, { method: "DELETE" }),
    test: (id: string) =>
      request<PushDevice>(`/push/devices/${encodeURIComponent(id)}/test`, { method: "POST" }),
    /** Says the app is in front, showing this task if any. */
    present: (looking?: string) =>
      request<{ ok: true }>("/push/presence", {
        method: "POST",
        body: JSON.stringify(looking ? { looking } : {}),
      }),
  },
  projects: {
    list: () => request<ProjectInfo[]>("/projects"),
    candidates: () => request<string[]>("/projects/candidates"),
    add: (folder: string) =>
      request<ProjectInfo>("/projects", {
        method: "POST",
        body: JSON.stringify({ folder, confirm: true }),
      }),
    remove: (folder: string) =>
      request<{ ok: true }>("/projects/remove", {
        method: "POST",
        body: JSON.stringify({ folder }),
      }),
    git: () => request<ProjectGit[]>("/projects/git"),
    changes: (folder: string) =>
      request<ProjectChanges>(`/projects/changes?folder=${encodeURIComponent(folder)}`),
    push: (folder: string) =>
      request<{ ok: true }>("/projects/push", { method: "POST", body: JSON.stringify({ folder }) }),
  },
  queue: {
    add: (project: string, ask: string, doer?: Vendor, review?: ReviewChoice) =>
      request<QueueItem>("/queue", {
        method: "POST",
        body: JSON.stringify({ project, ask, doer, review }),
      }),
    /** Cancel, try again, merge, or move a waiting task up or down. */
    act: (id: string, action: "cancel" | "retry" | "merge" | "up" | "down" | "from-last-commit") =>
      request<unknown>(`/queue/${encodeURIComponent(id)}/${action}`, { method: "POST" }),
    /** Rewrites a task that hasn't started. */
    edit: (id: string, ask: string) =>
      request<QueueItem>(`/queue/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ ask }),
      }),
    /** Adds instructions to a task: a running one starts again with them, a finished one reopens. */
    more: (id: string, text: string) =>
      request<QueueItem>(`/queue/${encodeURIComponent(id)}/more`, {
        method: "POST",
        body: JSON.stringify({ text }),
      }),
    discard: (id: string) =>
      request<{ ok: true }>(`/queue/${encodeURIComponent(id)}`, { method: "DELETE" }),
    diff: (id: string) =>
      request<{ text: string; cut: boolean }>(`/queue/${encodeURIComponent(id)}/diff`),
    git: () => request<QueueGit>("/queue/git"),
    pause: () => request<{ ok: true }>("/queue/pause", { method: "POST" }),
    /** How many tasks run at the same time, across all projects. */
    atOnce: (count: number) =>
      request<{ atOnce: number }>("/queue/at-once", {
        method: "PUT",
        body: JSON.stringify({ count }),
      }),
    resume: () => request<{ ok: true }>("/queue/resume", { method: "POST" }),
    push: (project: string) =>
      request<{ ok: true }>("/queue/push", { method: "POST", body: JSON.stringify({ project }) }),
    /** `review: "other"` goes back to the other AI reviewing. */
    settings: (
      project: string,
      settings: Omit<ProjectSettings, "review" | "reviewer" | "approvals"> & {
        review?: "auto" | "always" | "none";
        reviewer?: "other" | "same";
        approvals?: "ask" | "auto" | "trusted";
      },
    ) =>
      request<ProjectSettings>("/queue/settings", {
        method: "PUT",
        body: JSON.stringify({ project, ...settings }),
      }),
  },
  removeCommandRule: (id: string) =>
    request<{ ok: true }>(`/command-rules/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

const parse = <T>(event: Event) => JSON.parse((event as MessageEvent<string>).data) as T;

/**
 * Streams one process's output: first what it printed so far (`initial`, which replaces what
 * was shown), then new output, then its exit, after which the stream closes. A dropped stream
 * picks up where it left off; one the browser gave up on, such as after a restart, is opened
 * again with backoff, and `onLost` says so once each time.
 */
export function streamOutput(
  id: string,
  handlers: {
    /** `gap` is true when output before `data` isn't shown: not kept, or skipped to catch up. */
    onData: (data: string, initial: boolean, gap: boolean) => void;
    onExit: (process: ProcessView) => void;
    onLost?: () => void;
  },
): () => void {
  let es: EventSource | undefined;
  let last = "";
  let delay = 1000;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  let lost = false;
  const open = () => {
    const query = new URLSearchParams();
    const auth = token();
    if (auth) query.set("token", auth);
    if (last) query.set("from", last);
    const qs = query.toString();
    const source = new EventSource(
      `/api/processes/${encodeURIComponent(id)}/output${qs ? `?${qs}` : ""}`,
    );
    es = source;
    source.onopen = () => {
      delay = 1000;
      lost = false;
    };
    source.addEventListener("output", (e) => {
      const message = e as MessageEvent<string>;
      if (message.lastEventId) last = message.lastEventId;
      const { data, initial, truncated, skipped } = parse<{
        data: string;
        initial?: boolean;
        truncated?: boolean;
        skipped?: boolean;
      }>(e);
      handlers.onData(data, initial === true, truncated === true || skipped === true);
    });
    source.addEventListener("exit", (e) => {
      done = true;
      source.close();
      handlers.onExit(parse<ProcessView>(e));
    });
    source.onerror = () => {
      if (done || source.readyState !== EventSource.CLOSED) return;
      if (!lost) handlers.onLost?.();
      lost = true;
      retry = setTimeout(open, delay);
      delay = Math.min(delay * 2, 30_000);
    };
  };
  open();
  return () => {
    done = true;
    clearTimeout(retry);
    es?.close();
  };
}

/**
 * Opens the live stream. EventSource retries a dropped connection by itself (resuming with
 * Last-Event-ID) but gives up for good on an error status, so then this reconnects with backoff,
 * and asks for the token when the server answers 401.
 */
export function connect(store: Store): () => void {
  let source: EventSource | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  let stopped = false;

  const retry = async () => {
    const auth = token();
    const status = await fetch(
      "/api/health",
      auth ? { headers: { authorization: `Bearer ${auth}` } } : {},
    )
      .then((r) => r.status)
      .catch(() => 0);
    if (stopped) return;
    if (status === 401) return store.dispatch({ type: "auth-required" });
    // A refused host or origin won't fix itself by retrying.
    if (status === 403) return store.dispatch({ type: "forbidden" });
    timer = setTimeout(open, delay);
    delay = Math.min(delay * 2, 30_000);
  };

  function open() {
    const auth = token();
    const es = new EventSource(`/api/events${auth ? `?token=${encodeURIComponent(auth)}` : ""}`);
    source = es;
    es.onopen = () => {
      delay = 1000;
      store.dispatch({ type: "connection", connected: true });
    };
    es.onerror = () => {
      store.dispatch({ type: "connection", connected: false });
      if (es.readyState === EventSource.CLOSED) void retry();
    };
    es.addEventListener("gap", () => store.dispatch({ type: "gap" }));
    es.addEventListener("snapshot", (e) => {
      const { tasks, approvals, processes, queue, projects } = parse<{
        tasks: TaskView[];
        approvals: ApprovalView[];
        processes?: ProcessView[];
        queue?: QueueView;
        projects?: ProjectInfo[];
      }>(e);
      store.dispatch({
        type: "snapshot",
        tasks,
        approvals,
        processes: processes ?? [],
        ...(queue ? { queue } : {}),
        ...(projects ? { projects } : {}),
      });
    });
    es.addEventListener("projects", (e) => {
      const { projects } = parse<{ projects: ProjectInfo[] }>(e);
      store.dispatch({ type: "projects", projects });
    });
    es.addEventListener("queue", (e) => {
      const { queue } = parse<{ queue: QueueView }>(e);
      store.dispatch({ type: "queue", queue });
    });
    es.addEventListener("processes", (e) => {
      const { processes } = parse<{ processes: ProcessView[] }>(e);
      store.dispatch({ type: "processes", processes });
    });
    es.addEventListener("task", (e) => {
      const change = parse<TaskChange>(e);
      if (change.kind === "task") store.dispatch({ type: "task", task: change.task });
    });
    es.addEventListener("approvals", (e) => {
      const change = parse<TaskChange>(e);
      if (change.kind === "approvals")
        store.dispatch({ type: "approvals", approvals: change.approvals });
    });
    es.addEventListener("agent", (e) =>
      store.dispatch({ type: "agent", event: parse<AgentEvent>(e) }),
    );
  }

  open();
  return () => {
    stopped = true;
    clearTimeout(timer);
    source?.close();
  };
}

/** Sent on window once Crosswise is back from a restart, so the app reads what it can do again. */
export const RESTARTED = "crosswise:restarted";

/**
 * After a restart: waits for Crosswise to go down and come back, up to `limitMs`. True once it
 * answers again.
 */
export async function waitForRestart(limitMs = 60_000, everyMs = 1000): Promise<boolean> {
  const up = () =>
    fetch("/api/health", token() ? { headers: { authorization: `Bearer ${token()}` } } : {})
      .then((r) => r.ok)
      .catch(() => false);
  const pause = () => new Promise((resolve) => setTimeout(resolve, everyMs));
  const until = Date.now() + limitMs;
  // It answers for a moment while it finishes its work, so first wait for it to stop.
  let down = false;
  const downBy = Date.now() + Math.min(15_000, limitMs);
  while (!down && Date.now() < downBy) {
    down = !(await up());
    if (!down) await pause();
  }
  while (Date.now() < until) {
    if (await up()) return true;
    await pause();
  }
  return false;
}
