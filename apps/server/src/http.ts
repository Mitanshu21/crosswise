import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { EventBus, Vendor } from "@crosswise/core";
import {
  type CommandRules,
  keepTail,
  type ProcessInfo,
  type ProcessManager,
} from "@crosswise/shell";
import { type AiChoice, AiSetupError, type aiSetup } from "./ai.js";
import { MAX_NOTES, type Notes, NotesConflictError } from "./notes.js";
import {
  fromThisComputer,
  LOOPBACK,
  type TailnetAccess,
  tailnetAllowed,
  trustedSource,
} from "./origin.js";
import type { PhoneStatus } from "./phone.js";
import type { PhoneAccess } from "./phone-access.js";
import type { Preview } from "./preview.js";
import { ProjectError, type ProjectInfo, type Projects } from "./projects.js";
import { type Push, PushError } from "./push.js";
import { QueueError, type QueueService, type QueueView } from "./queue/service.js";
import type { StaticSite } from "./static.js";
import type { TaskChange, TaskService, TaskView } from "./tasks.js";

export interface HttpOptions {
  bus: EventBus;
  tasks: TaskService;
  /** When set, every /api request must carry it as a bearer token (or ?token= for the stream). */
  token?: string;
  /** Close a stream whose unsent data passes this many bytes; the client reconnects and replays. */
  maxBufferedBytes?: number;
  heartbeatMs?: number;
  /**
   * Host names the API answers to, also checked against a browser's Origin, so a web page on
   * another site (or one rebound to 127.0.0.1) cannot call it. Defaults to loopback names.
   */
  allowedHostnames?: readonly string[];
  /** The built web app, served for every path outside /api. */
  site?: StaticSite;
  /** The person's notes, read and written at /api/notes. */
  notes?: Notes;
  /** Each step of using Crosswise on a phone, checked live, at GET /api/phone. */
  phone?: () => Promise<PhoneStatus>;
  /** Starts a morning brief now, at POST /api/brief; left out when the GitHub tools are off. */
  startBrief?: () => TaskView;
  /** The brief still running, if any; a second one isn't started while it is. */
  briefRunning?: () => TaskView | undefined;
  /** The commands the person allowed for good, listed and removed at /api/command-rules. */
  rules?: CommandRules;
  /** Commands agents started, listed, streamed and stopped at /api/processes. */
  processes?: ProcessManager;
  /** Who may in through `tailscale serve`. */
  tailnet?: TailnetAccess;
  /** The dev server preview, picked at /api/preview. */
  preview?: Preview;
  /** How often new output is sent to a terminal; chunks in between are joined. */
  outputBatchMs?: number;
  /** Most output held for a terminal that can't keep up; older output past this is skipped. */
  maxPendingOutput?: number;
  /** What this server can do, shown by /api/health so the app can offer it. */
  features?: Features;
  /** The task queue, at /api/queue, when a coding agent and project folders are set. */
  queue?: QueueService;
  /** The project folders, listed, added and removed at /api/projects. */
  projects?: Projects;
  /** Which AIs Crosswise uses, checked and changed at /api/ai. */
  ai?: ReturnType<typeof aiSetup>;
  /** Stops Crosswise for `pnpm start` to run it again, at POST /api/restart. */
  restart?: () => void;
  /** Turns phone access on or off with a restart, at POST /api/phone/access. */
  phoneAccess?: PhoneAccess;
  /** Devices that get notifications, added, tested and removed at /api/push. */
  push?: Push;
}

export interface Features {
  github: boolean;
  /** The AIs set up. With one, it reviews its own work. */
  models?: readonly ("anthropic" | "openai")[];
  brief: { at: string; timeZone: string } | null;
  /** The normal link through Tailscale, and the address the fallback link uses, when it's on. */
  tailnet?: { url: string; ip?: string };
  /** The folders commands run in, when commands are on. */
  projects?: readonly string[];
  /** True when projects can be added and removed in the app. */
  addProjects?: boolean;
  /** True when the task queue is on. */
  queue?: boolean;
  /** True when devices can get notifications. */
  push?: boolean;
  /** Where the dev server preview listens, and Crosswise's own ports it never shows. */
  preview?: {
    port: number;
    reserved: number[];
    /** The preview's address through `tailscale serve`, by tailnet host name. */
    tailnet?: { hosts: string[]; port: number };
  };
}

const MAX_BODY_BYTES = 64 * 1024;
const VENDORS: ReadonlySet<string> = new Set(["anthropic", "openai"]);

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** What every open event stream hears: tasks, approvals, and the list of processes. */
export type StreamChange =
  | TaskChange
  | { kind: "processes"; processes: ProcessInfo[] }
  | { kind: "queue"; queue: QueueView }
  | { kind: "projects"; projects: ProjectInfo[] };

export interface CrosswiseHttp {
  server: Server;
  /** Send a change to every open stream. */
  broadcast(change: StreamChange): void;
}

export function createHttpServer(options: HttpOptions): CrosswiseHttp {
  const { bus, tasks, token, processes, maxBufferedBytes = 1 << 20 } = options;
  const { heartbeatMs = 15_000, outputBatchMs = 50, maxPendingOutput = 256_000 } = options;
  const hostnames = new Set(options.allowedHostnames ?? LOOPBACK);
  const streams = new Set<ServerResponse>();

  const write = (res: ServerResponse, chunk: string) => {
    if (res.writableLength > maxBufferedBytes) {
      res.destroy();
      return;
    }
    res.write(chunk);
  };

  const broadcast = (change: StreamChange) => {
    const chunk = `event: ${change.kind}\ndata: ${JSON.stringify(change)}\n\n`;
    for (const res of streams) write(res, chunk);
  };

  // Every open stream hears when a process starts or ends; output goes only to its own stream.
  processes?.subscribe((event) => {
    if (event.type !== "process.output") {
      broadcast({ kind: "processes", processes: listProcesses(processes) });
    }
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      // Before anything, the page included, since Funnel or a tagged device may have sent it.
      if (!tailnetAllowed(req, options.tailnet)) {
        throw new HttpError(403, "This Tailscale account may not use Crosswise");
      }
      if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) {
        if (options.site?.serve(req, res, url.pathname)) return;
        throw new HttpError(404, "Not found");
      }
      if (!trustedSource(req, hostnames)) throw new HttpError(403, "Forbidden host or origin");
      const isStream =
        req.method === "GET" &&
        (url.pathname === "/api/events" || /^\/api\/processes\/[^/]+\/output$/.test(url.pathname));
      if (token && !authorized(req, isStream ? url : undefined, token)) {
        throw new HttpError(401, "Unauthorized");
      }
      await route(req, res, url);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : "Internal error";
      if (status === 500) console.error("[crosswise] request failed:", error);
      json(res, status, { error: message });
    }
  });

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const parts = url.pathname.split("/").filter(Boolean).slice(1);
    const [resource, id, action] = parts;

    if (method === "GET" && resource === "health" && !id) {
      const features = options.features ?? { github: false, brief: null };
      // Projects change while Crosswise runs, so the list is read each time.
      const live = options.projects
        ? {
            projects: options.projects
              .list()
              .filter((p) => !p.missing)
              .map((p) => p.folder),
            addProjects: options.projects.canAdd,
          }
        : {};
      return json(res, 200, { ok: true, features: { ...features, ...live } });
    }
    if (method === "GET" && resource === "phone" && !id && options.phone) {
      const problem = options.phoneAccess?.problem;
      return json(res, 200, {
        ...(await options.phone()),
        access: {
          button: Boolean(options.phoneAccess && options.restart) && fromThisComputer(req),
          ...(problem ? { error: problem.message } : {}),
          ...(problem?.port ? { port: problem.port } : {}),
        },
      });
    }
    if (method === "POST" && resource === "phone" && id === "access" && options.phoneAccess) {
      if (!options.restart) {
        throw new HttpError(
          409,
          "Crosswise wasn't started with pnpm start, so it can't restart itself. Stop it and start it again with pnpm start --phone.",
        );
      }
      if (!fromThisComputer(req)) {
        throw new HttpError(403, "Turn phone access on or off on the computer that runs Crosswise");
      }
      const body = await readJson(req);
      if (typeof body.on !== "boolean") throw new HttpError(400, "on must be true or false");
      const port = body.port;
      if (
        port !== undefined &&
        (!body.on || !Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535)
      ) {
        throw new HttpError(400, "port must be a port number, and only when turning it on");
      }
      const { token } = options.phoneAccess.request(body.on, port as number | undefined);
      const restart = options.restart;
      res.once("finish", () => restart());
      return json(res, 202, { restarting: true, ...(token ? { token } : {}) });
    }
    if (resource === "ai" && !id && options.ai) {
      if (method === "GET") {
        return json(res, 200, { ...(await options.ai.view()), here: fromThisComputer(req) });
      }
      if (method === "PUT") {
        // Keys and the way this computer reaches its AIs change only from the computer itself.
        if (!fromThisComputer(req)) {
          throw new HttpError(403, "Change your AIs on the computer that runs Crosswise");
        }
        const body = await readJson(req);
        try {
          const view = await options.ai.save(body as AiChoice);
          return json(res, 200, { ...view, here: true });
        } catch (error) {
          if (error instanceof AiSetupError) throw new HttpError(400, error.message);
          throw error;
        }
      }
    }
    if (method === "POST" && resource === "restart" && !id) {
      if (!options.restart) {
        throw new HttpError(
          409,
          "Crosswise wasn't started with pnpm start, so it can't restart itself. Stop it and start it again.",
        );
      }
      if (!fromThisComputer(req)) {
        throw new HttpError(403, "Restart Crosswise from the computer that runs it");
      }
      const restart = options.restart;
      // After the answer has gone, so the page hears the restart began.
      res.once("finish", () => restart());
      return json(res, 202, { restarting: true });
    }
    if (method === "POST" && resource === "brief" && !id && options.startBrief) {
      const running = options.briefRunning?.();
      if (running) return json(res, 409, { error: "A brief is already running", task: running });
      return json(res, 201, options.startBrief());
    }
    if (method === "GET" && resource === "events" && !id) return openStream(req, res, url);

    if (resource === "tasks") {
      if (method === "GET" && !id) return json(res, 200, tasks.list());
      if (method === "POST" && !id) {
        const body = await readJson(req);
        const ask = typeof body.ask === "string" ? body.ask : "";
        if (!ask.trim()) throw new HttpError(400, "ask must be a non-empty string");
        if (body.doer !== undefined && !VENDORS.has(String(body.doer))) {
          throw new HttpError(400, "doer must be anthropic or openai");
        }
        if (body.doer !== undefined && !tasks.models().includes(body.doer as Vendor)) {
          throw new HttpError(
            400,
            `${body.doer === "anthropic" ? "Claude" : "GPT"} isn't set up here`,
          );
        }
        let project: string | undefined;
        if (body.project !== undefined) {
          // Only a project that is here now: its code is what the chat will read.
          const found = options.projects
            ?.list()
            .find((p) => p.folder === body.project && !p.missing);
          if (!found) throw new HttpError(400, "That isn't one of your projects");
          project = found.folder;
        }
        const review = reviewChoice(body.review);
        if (tasks.models().length === 0) {
          throw new HttpError(409, "No AI is set up yet. Pick Claude, GPT or both in Settings.");
        }
        return json(
          res,
          201,
          tasks.create(ask, body.doer as Vendor | undefined, {
            ...(project ? { project } : {}),
            ...(review ? { review } : {}),
          }),
        );
      }
      if (method === "GET" && id && !action) {
        const task = tasks.get(id);
        if (!task) throw new HttpError(404, "No such task");
        return json(res, 200, task);
      }
      if (method === "POST" && id && action === "cancel" && parts.length === 3) {
        if (!tasks.cancel(id)) throw new HttpError(409, "Task is not running");
        return json(res, 202, { ok: true });
      }
      if (method === "POST" && id && action === "check" && parts.length === 3) {
        // The review runs on; the app follows it on the live stream.
        let done: Promise<unknown>;
        try {
          done = tasks.check(id);
        } catch (error) {
          throw new HttpError(409, error instanceof Error ? error.message : "It can't be checked");
        }
        done.catch((error) => console.error("[crosswise] double-check failed:", error));
        return json(res, 202, { ok: true });
      }
    }

    if (resource === "notes" && !id && options.notes) {
      if (method === "GET") return json(res, 200, options.notes.get());
      if (method === "PUT") {
        const body = await readJson(req);
        if (typeof body.text !== "string") throw new HttpError(400, "text must be a string");
        const base = body.baseUpdatedAt;
        if (base !== undefined && (typeof base !== "number" || !Number.isFinite(base))) {
          throw new HttpError(400, "baseUpdatedAt must be a number");
        }
        if (body.text.length > MAX_NOTES * 2) {
          throw new HttpError(413, `Notes can be at most ${MAX_NOTES} characters`);
        }
        try {
          return json(res, 200, await options.notes.set(body.text, base as number | undefined));
        } catch (error) {
          if (error instanceof NotesConflictError) {
            return json(res, 409, { error: error.message, current: error.current });
          }
          if (error instanceof RangeError) throw new HttpError(413, error.message);
          throw error;
        }
      }
    }

    if (resource === "preview" && options.preview && !id) {
      const { preview } = options;
      if (method === "GET") return json(res, 200, { port: preview.target() ?? null });
      if (method === "POST") {
        const { port } = await readJson(req);
        if (!Number.isInteger(port)) throw new HttpError(400, "port must be a whole number");
        try {
          preview.select(port as number);
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
        // A fresh pass each time, for the frame and for opening it in its own tab.
        const ticket = preview.ticket();
        return json(res, 200, { port, ...(ticket ? { ticket } : {}) });
      }
    }

    if (resource === "push" && options.push) {
      try {
        return await pushRoute(options.push, req, res, method, parts.slice(1));
      } catch (error) {
        if (error instanceof PushError) throw new HttpError(error.status, error.message);
        throw error;
      }
    }

    if (resource === "command-rules" && options.rules) {
      if (method === "GET" && !id) return json(res, 200, options.rules.list());
      if (method === "DELETE" && id && !action) {
        if (!(await options.rules.remove(id))) throw new HttpError(404, "No such rule");
        return json(res, 200, { ok: true });
      }
    }

    if (resource === "processes" && processes) {
      if (method === "GET" && !id) return json(res, 200, listProcesses(processes));
      const known = id ? processes.get(id) : undefined;
      if (id && !known) throw new HttpError(404, "No such process");
      if (method === "GET" && known && action === "output" && parts.length === 3) {
        return streamOutput(req, res, url, processes, known);
      }
      // The person stopping a process from the app needs no approval: it's their own act.
      if (method === "POST" && id && action === "stop" && parts.length === 3) {
        return json(res, 200, await processes.stop(id));
      }
    }

    if (resource === "projects" && options.projects) {
      try {
        return await projectsRoute(options.projects, req, res, url, method, parts.slice(1));
      } catch (error) {
        if (error instanceof ProjectError) throw new HttpError(error.status, error.message);
        throw error;
      }
    }

    if (resource === "queue" && options.queue) {
      try {
        return await queueRoute(options.queue, req, res, method, parts.slice(1));
      } catch (error) {
        if (error instanceof QueueError) throw new HttpError(error.status, error.message);
        throw error;
      }
    }

    if (resource === "approvals") {
      if (method === "GET" && !id) return json(res, 200, tasks.approvals());
      if (method === "POST" && id && !action) {
        const body = await readJson(req);
        if (typeof body.approved !== "boolean")
          throw new HttpError(400, "approved must be a boolean");
        const remember = rememberHow(body.remember);
        let answered: boolean;
        try {
          answered = await tasks.answer(id, body.approved, remember);
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
        if (!answered) throw new HttpError(404, "No such approval waiting");
        return json(res, 200, { ok: true });
      }
    }
    throw new HttpError(404, "Not found");
  }

  function openStream(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const header = req.headers["last-event-id"];
    const after = Number(
      Array.isArray(header) ? header[0] : (header ?? url.searchParams.get("after") ?? 0),
    );
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders();
    streams.add(res);
    // Current state first: task and approval changes are not replayed, only agent events are.
    const state = {
      tasks: tasks.list(),
      approvals: tasks.approvals(),
      ...(processes ? { processes: listProcesses(processes) } : {}),
      ...(options.queue ? { queue: options.queue.view() } : {}),
      ...(options.projects ? { projects: options.projects.list() } : {}),
    };
    write(res, `event: snapshot\ndata: ${JSON.stringify(state)}\n\n`);
    const send = ({ id, event }: { id: number; event: unknown }) =>
      write(res, `id: ${id}\nevent: agent\ndata: ${JSON.stringify(event)}\n\n`);
    const unsubscribe = bus.subscribe(send);
    const replay = bus.since(after);
    const first = replay[0]?.id;
    if (Number.isInteger(after) && after > 0 && first !== undefined && first > after + 1) {
      write(res, `event: gap\ndata: ${JSON.stringify({ after, next: first })}\n\n`);
    }
    for (const envelope of replay) send(envelope);
    const heartbeat = setInterval(() => write(res, ": ping\n\n"), heartbeatMs);
    heartbeat.unref();
    res.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
      streams.delete(res);
    });
  }

  /**
   * One process's output as a stream: what's kept so far, then new output in batches, then its
   * exit. Each output message carries an id, so a client that reconnects, with `Last-Event-ID`
   * or `?from=`, gets only what it missed when that is still kept. While the client is behind,
   * such as a phone on a slow link, new output waits; past `maxPendingOutput` the oldest of it
   * is skipped and the next message says so.
   */
  function streamOutput(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    manager: ProcessManager,
    info: ProcessInfo,
  ): void {
    const { id } = info;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders();
    // Where the client's copy ends, counted from this process's first character.
    let offset = 0;
    // Never dropped for being slow: what it can't take yet waits in `pending`, which is capped.
    const send = (event: string, data: unknown, eventId?: string) => {
      if (res.writableEnded) return;
      res.write(
        `${eventId ? `id: ${eventId}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
      );
    };
    const sendOutput = (data: Record<string, unknown> & { data: string }, end: number) => {
      offset = end;
      send("output", data, `${info.startedAt}-${end}`);
    };
    let pending = "";
    // Characters printed since `offset`, which is more than `pending` holds once some were skipped.
    let pendingChars = 0;
    let skipped = false;
    let timer: NodeJS.Timeout | undefined;
    let waiting = false;
    const take = () => {
      const data = skipped ? { data: pending, skipped } : { data: pending };
      const end = offset + pendingChars;
      pending = "";
      pendingChars = 0;
      skipped = false;
      return [data, end] as const;
    };
    const flush = () => {
      timer = undefined;
      if (!pending || waiting || res.writableEnded) return;
      if (res.writableLength > maxBufferedBytes) {
        waiting = true;
        res.once("drain", () => {
          waiting = false;
          flush();
        });
        return;
      }
      sendOutput(...take());
    };
    // Taken in the same tick as subscribing, so no output falls between the two.
    const { text, truncated, end } = manager.output(id);
    const unsubscribe = manager.subscribe((event) => {
      if (event.type === "process.output" && event.id === id) {
        pending += event.data;
        pendingChars += event.data.length;
        if (pending.length > maxPendingOutput) {
          pending = keepTail(pending, maxPendingOutput);
          skipped = true;
        }
        timer ??= setTimeout(flush, outputBatchMs);
      } else if (event.type === "process.exited" && event.process.id === id) {
        clearTimeout(timer);
        // The end flushes whatever is buffered, so the rest goes out however slow the client.
        if (pending) sendOutput(...take());
        send("exit", event.process);
        res.end();
      }
    });
    // The browser sends Last-Event-ID only when it reconnects by itself, which makes it newer
    // than the `from` that was in the URL when this EventSource was opened.
    const resume = /^(\d+)-(\d+)$/.exec(
      req.headers["last-event-id"]?.toString() || url.searchParams.get("from") || "",
    );
    const from = resume && Number(resume[1]) === info.startedAt ? Number(resume[2]) : undefined;
    const start = end - text.length;
    if (from !== undefined && from < start) {
      // What it missed is partly gone, so it gets what's kept after a gap, on top of what it shows.
      sendOutput({ data: keepTail(text, maxPendingOutput), skipped: true }, end);
    } else if (from !== undefined && from <= end) {
      // Only what the client missed, which may itself be long after a long time away.
      const missed = text.slice(from - start);
      const kept = keepTail(missed, maxPendingOutput);
      offset = from;
      if (missed)
        sendOutput(
          kept.length < missed.length ? { data: kept, skipped: true } : { data: kept },
          end,
        );
    } else {
      const kept = keepTail(text, maxPendingOutput);
      sendOutput(
        { data: kept, truncated: truncated || kept.length < text.length, initial: true },
        end,
      );
    }
    const now = manager.get(id);
    if (now?.status === "exited") {
      send("exit", now);
      res.end();
    }
    const heartbeat = setInterval(() => res.writableEnded || res.write(": ping\n\n"), heartbeatMs);
    heartbeat.unref();
    const close = () => {
      clearInterval(heartbeat);
      clearTimeout(timer);
      unsubscribe();
    };
    res.on("close", close);
    req.on("close", close);
  }

  return { server, broadcast };
}

/** Running ones first, then the newest. */
function listProcesses(manager: ProcessManager): ProcessInfo[] {
  return manager
    .list()
    .sort(
      (a, b) =>
        Number(b.status === "running") - Number(a.status === "running") ||
        b.startedAt - a.startedAt,
    );
}

/** Who reviews a new chat or task: the other AI, the same one afresh, or none; left out, the default. */
function reviewChoice(value: unknown): "auto" | "always" | "none" | undefined {
  if (value === undefined) return undefined;
  if (value === "auto" || value === "always" || value === "none") return value;
  throw new HttpError(400, "review must be auto, always or none");
}

/** A bearer header, or `?token=` only on the event stream, since EventSource cannot set headers. */
function authorized(req: IncomingMessage, url: URL | undefined, token: string): boolean {
  const header = req.headers.authorization;
  const given = header?.startsWith("Bearer ") ? header.slice(7) : url?.searchParams.get("token");
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function projectsRoute(
  projects: Projects,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  parts: string[],
): Promise<void> {
  const [action, ...rest] = parts;
  if (rest.length > 0) throw new HttpError(404, "Not found");
  if (!action && method === "GET") return json(res, 200, projects.list());
  if (action === "candidates" && method === "GET")
    return json(res, 200, await projects.candidates());
  if (action === "git" && method === "GET") return json(res, 200, await projects.git());
  if (action === "changes" && method === "GET") {
    const folder = url.searchParams.get("folder");
    if (!folder) throw new HttpError(400, "folder is needed");
    return json(res, 200, await projects.changes(folder));
  }
  const folder = async () => {
    const body = await readJson(req);
    if (typeof body.folder !== "string") throw new HttpError(400, "folder must be a string");
    return body;
  };
  if (!action && method === "POST") {
    const body = await folder();
    // The app asks the person first; this makes a plain request without that step fail.
    if (body.confirm !== true) throw new HttpError(400, "Confirm adding the project");
    return json(res, 201, await projects.add(body.folder as string));
  }
  if (action === "remove" && method === "POST") {
    await projects.remove((await folder()).folder as string);
    return json(res, 200, { ok: true });
  }
  if (action === "push" && method === "POST") {
    await projects.push((await folder()).folder as string);
    return json(res, 200, { ok: true });
  }
  if (action && !["candidates", "git", "changes", "remove", "push"].includes(action))
    throw new HttpError(404, "Not found");
  throw new HttpError(405, "Method not allowed");
}

async function queueRoute(
  queue: QueueService,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  parts: string[],
): Promise<void> {
  const [first, action, ...rest] = parts;
  const text = (body: Record<string, unknown>, key: string) => {
    if (typeof body[key] !== "string") throw new HttpError(400, `${key} must be a string`);
    return body[key] as string;
  };
  if (!first) {
    if (method === "GET") return json(res, 200, queue.view());
    if (method === "POST") {
      const body = await readJson(req);
      if (body.doer !== undefined && !VENDORS.has(String(body.doer))) {
        throw new HttpError(400, "doer must be anthropic or openai");
      }
      const item = queue.add(
        text(body, "project"),
        text(body, "ask"),
        body.doer as Vendor | undefined,
        reviewChoice(body.review),
      );
      return json(res, 201, item);
    }
  }
  if (rest.length > 0) throw new HttpError(404, "Not found");
  if (first === "git" && !action && method === "GET")
    return json(res, 200, await queue.gitStatus());
  if (first === "pause" && !action && method === "POST") {
    queue.pause();
    return json(res, 200, { ok: true });
  }
  if (first === "resume" && !action && method === "POST") {
    queue.resume();
    return json(res, 200, { ok: true });
  }
  if (first === "push" && !action && method === "POST") {
    await queue.push(text(await readJson(req), "project"));
    return json(res, 200, { ok: true });
  }
  if (first === "settings" && !action && method === "PUT") {
    const body = await readJson(req);
    const settings = {
      setup: body.setup,
      test: body.test,
      review: body.review,
      reviewer: body.reviewer,
      approvals: body.approvals,
    } as Record<string, unknown>;
    return json(res, 200, queue.setSettings(text(body, "project"), settings as never));
  }
  if (first === "at-once" && !action && method === "PUT") {
    const count = (await readJson(req)).count;
    return json(res, 200, {
      atOnce: queue.setAtOnce(typeof count === "number" ? count : Number.NaN),
    });
  }
  if (!first || ["git", "pause", "resume", "push", "settings", "at-once"].includes(first)) {
    throw new HttpError(405, "Method not allowed");
  }
  const id = first;
  if (!queue.get(id)) throw new HttpError(404, "No such task");
  if (method === "GET" && action === "diff") return json(res, 200, await queue.diff(id));
  if (method === "DELETE" && !action) {
    await queue.discard(id);
    return json(res, 200, { ok: true });
  }
  if (method === "PUT" && !action)
    return json(res, 200, queue.edit(id, text(await readJson(req), "ask")));
  if (method === "POST" && action === "more") {
    return json(res, 200, await queue.addMore(id, text(await readJson(req), "text")));
  }
  if (method === "POST") {
    if (action === "cancel") queue.cancel(id);
    else if (action === "retry") await queue.retry(id);
    else if (action === "from-last-commit") queue.startFromLastCommit(id);
    else if (action === "up" || action === "down") queue.move(id, action === "up" ? -1 : 1);
    else if (action === "merge") return json(res, 200, await queue.merge(id));
    else throw new HttpError(404, "Not found");
    return json(res, 200, { ok: true });
  }
  throw new HttpError(405, "Method not allowed");
}

/** `remember` is true, or { pattern, everywhere } with booleans, to allow the command for good. */
function rememberHow(value: unknown): boolean | { pattern?: boolean; everywhere?: boolean } {
  if (value === undefined || typeof value === "boolean") return value === true;
  const how = value as Record<string, unknown> | null;
  const keys = how && typeof how === "object" ? Object.keys(how) : ["?"];
  if (
    keys.some((key) => key !== "pattern" && key !== "everywhere") ||
    keys.some((key) => typeof how?.[key] !== "boolean")
  ) {
    throw new HttpError(
      400,
      "remember must be true, or { pattern, everywhere } with true or false",
    );
  }
  return { pattern: how?.pattern === true, everywhere: how?.everywhere === true };
}

/** /api/push: the key a browser subscribes with, and the devices that get notifications. */
async function pushRoute(
  push: Push,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  [what, id, action, ...rest]: string[],
): Promise<void> {
  if (method === "GET" && !what) {
    return json(res, 200, { key: push.publicKey, devices: push.devices() });
  }
  if (method === "POST" && what === "presence" && !id) {
    const { looking } = await readJson(req);
    if (looking !== undefined && (typeof looking !== "string" || looking.length > 200)) {
      throw new HttpError(400, "looking must be the id of the task the app shows");
    }
    push.present(looking);
    return json(res, 200, { ok: true });
  }
  if (what === "devices" && !rest.length) {
    if (method === "PUT" && !id) {
      const body = await readJson(req);
      return json(res, 200, await push.add(body.subscription, body.name, body.kinds));
    }
    if (method === "DELETE" && id && !action) {
      if (!(await push.remove(id))) throw new HttpError(404, "No such device");
      return json(res, 200, { ok: true });
    }
    if (method === "POST" && id && action === "test") return json(res, 200, await push.test(id));
  }
  throw new HttpError(404, "Not found");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = req.headers["content-type"] ?? "";
  if (!type.startsWith("application/json")) throw new HttpError(415, "Send JSON");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Body too large");
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "Body must be a JSON object");
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}
