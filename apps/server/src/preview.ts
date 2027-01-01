import { randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  request,
  type Server,
} from "node:http";
import { connect, type LookupFunction } from "node:net";
import { type Duplex, pipeline } from "node:stream";
import type { ProcessManager } from "@crosswise/shell";
import { LOOPBACK, type TailnetAccess, tailnetAllowed, trustedSource } from "./origin.js";

const COOKIE = "crosswise_preview";
const TICKET_PARAM = "crosswise_ticket";
const TICKET_MS = 60_000;
const SESSION_MS = 12 * 3_600_000;
/** Dev servers often listen on IPv6 only, as Vite does on macOS, so both are tried. */
const UPSTREAM = "localhost";
/** Resolves only to this machine, whatever the hosts file or DNS says `localhost` is. */
const loopback: LookupFunction = (_host, options, done) => {
  if (options.all) {
    done(null, [
      { address: "127.0.0.1", family: 4 },
      { address: "::1", family: 6 },
    ]);
  } else done(null, "127.0.0.1", 4);
};
/** About one connection, not the message, so a proxy never passes them on. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authorization",
  "proxy-authenticate",
  "proxy-connection",
];

export interface PreviewOptions {
  processes: ProcessManager;
  /** When set, the preview needs a ticket from the API, as the app needs the token. */
  token?: string;
  /** Who may in through `tailscale serve`. */
  tailnet?: TailnetAccess;
  /** Crosswise's own ports, never shown however a command names them. */
  reservedPorts?: readonly number[];
  allowedHostnames?: readonly string[];
  now?: () => number;
}

export interface Preview {
  server: Server;
  /** The dev server shown, while a running command still serves on it. */
  target(): number | undefined;
  /** Shows `port`, which must be one a running command printed. */
  select(port: number): void;
  /** A one-time pass that lets a browser into the preview, or undefined when none is needed. */
  ticket(): string | undefined;
}

/**
 * A dev server an agent started, shown on a port of its own, so its pages are another origin:
 * they can't read the app's token or call its API. It forwards only to ports that a running
 * command printed, never to anything else on this machine, and passes WebSockets for live reload.
 */
export function createPreview(options: PreviewOptions): Preview {
  const { processes, token, now = Date.now } = options;
  const hostnames = new Set(options.allowedHostnames ?? LOOPBACK);
  const tickets = new Map<string, number>();
  const sessions = new Map<string, number>();
  let selected: number | undefined;

  const reserved = new Set(options.reservedPorts ?? []);
  const serving = () =>
    new Set(processes.list().flatMap((p) => p.ports.filter((port) => !reserved.has(port))));
  const target = () => (selected !== undefined && serving().has(selected) ? selected : undefined);

  /** Who may in: with a token, a session cookie from a redeemed ticket. */
  const admitted = (req: IncomingMessage) => {
    if (!token) return true;
    const session = cookie(req.headers, COOKIE);
    const expires = session ? sessions.get(session) : undefined;
    return expires !== undefined && expires > now();
  };

  const server = createServer((req, res) => {
    // A page with no-referrer sends `Origin: null` on a form post; its Host is still checked.
    const opaque = req.headers.origin === "null";
    const checked = opaque ? { ...req, headers: { ...req.headers, origin: undefined } } : req;
    if (
      !trustedSource(checked as IncomingMessage, hostnames) ||
      !tailnetAllowed(req, options.tailnet)
    ) {
      return void res.writeHead(403).end("Forbidden host");
    }
    const url = new URL(req.url ?? "/", "http://preview");
    const ticket = url.searchParams.get(TICKET_PARAM);
    if (token && ticket) {
      const expires = tickets.get(ticket);
      tickets.delete(ticket);
      url.searchParams.delete(TICKET_PARAM);
      const headers: Record<string, string> = {
        location: samePlace(url.pathname) + url.search,
        "cache-control": "no-store",
      };
      if (expires !== undefined && expires > now()) {
        const session = randomBytes(24).toString("base64url");
        sessions.set(session, now() + SESSION_MS);
        headers["set-cookie"] =
          `${COOKIE}=${session}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}`;
      } else if (!admitted(req)) {
        // A used pass is fine again in a browser already let in, as when the frame reloads.
        return void res
          .writeHead(403)
          .end("This preview link has expired. Open it again from the app.");
      }
      return void res.writeHead(303, headers).end();
    }
    if (!admitted(req))
      return void res.writeHead(401).end("Open the preview from the Crosswise app.");
    // Every dev server shares this origin, so a service worker of one would stay for the next.
    if (req.headers["service-worker"] === "script") {
      return void res.writeHead(403).end("Service workers are off in the preview.");
    }
    const port = target();
    if (port === undefined) {
      return void res
        .writeHead(502, { "content-type": "text/plain; charset=utf-8" })
        .end("Nothing to preview: no running command serves this page right now.");
    }
    const upstream = request(
      {
        host: UPSTREAM,
        lookup: loopback,
        port,
        method: req.method,
        path: req.url,
        headers: forwardHeaders(req.headers, port, false),
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answerHeaders(answer.headers, port));
        // A browser that goes away, as on reload, ends the call to the dev server too.
        pipeline(answer, res, () => {});
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502).end("The dev server didn't answer.");
      else res.destroy();
    });
    pipeline(req, upstream, () => {});
  });

  // Live reload and other WebSockets go straight through, after the same checks.
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const port = target();
    if (
      !trustedSource(req, hostnames) ||
      !tailnetAllowed(req, options.tailnet) ||
      !admitted(req) ||
      port === undefined
    ) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = connect({ port, host: UPSTREAM, lookup: loopback }, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [name, value] of Object.entries(forwardHeaders(req.headers, port, true))) {
        for (const one of Array.isArray(value) ? value : [value]) {
          if (one !== undefined) lines.push(`${name}: ${one}`);
        }
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    const end = () => {
      upstream.destroy();
      socket.destroy();
    };
    upstream.on("error", end);
    socket.on("error", end);
  });

  return {
    server,
    target,
    select(port) {
      if (!serving().has(port)) throw new Error(`No running command serves port ${port}`);
      selected = port;
    },
    ticket() {
      if (!token) return undefined;
      const at = now();
      for (const [id, expires] of tickets) if (expires <= at) tickets.delete(id);
      for (const [id, expires] of sessions) if (expires <= at) sessions.delete(id);
      const ticket = randomBytes(24).toString("base64url");
      tickets.set(ticket, at + TICKET_MS);
      return ticket;
    },
  };
}

/** The request as the dev server expects it from a browser on its own address. */
function forwardHeaders(
  headers: IncomingHttpHeaders,
  port: number,
  upgrade: boolean,
): IncomingHttpHeaders {
  const own = `localhost:${port}`;
  const out = withoutHopByHop(headers, upgrade);
  // Who is signed in to Tailscale, and its address, are Crosswise's to know, not the project's.
  for (const name of Object.keys(out)) {
    if (name.startsWith("tailscale-") || name.startsWith("x-forwarded-")) delete out[name];
  }
  out.host = own;
  // Dev servers check these against their own address, as Vite does for its live reload.
  if (out.origin && out.origin !== "null") out.origin = `http://${own}`;
  if (typeof out.referer === "string") out.referer = `http://${own}${pathOf(out.referer)}`;
  const rest = (headers.cookie ?? "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith(`${COOKIE}=`));
  if (rest.length) out.cookie = rest.join("; ");
  else delete out.cookie;
  return out;
}

/** The dev server's answer, fit to show in the app's frame and to stay inside the preview. */
function answerHeaders(headers: IncomingHttpHeaders, port: number): IncomingHttpHeaders {
  const out = withoutHopByHop(headers, false);
  if (typeof out.location === "string") out.location = inPreview(out.location, port);
  // Framing is how the app shows it; a dev server's own rule against frames would leave it blank.
  delete out["x-frame-options"];
  const policy = out["content-security-policy"];
  if (typeof policy === "string") {
    // Several policies arrive joined by commas; each loses its frame-ancestors.
    out["content-security-policy"] = policy
      .split(",")
      .map((one) =>
        one
          .split(";")
          .filter((part) => !/^\s*frame-ancestors\b/i.test(part))
          .join(";"),
      )
      .join(",");
  }
  // The preview's own cookie is not the dev server's to set.
  const cookies = out["set-cookie"]?.filter((c) => !c.trimStart().startsWith(`${COOKIE}=`));
  if (cookies?.length) out["set-cookie"] = cookies;
  else delete out["set-cookie"];
  return out;
}

/** Leaves out headers about the connection itself; an upgrade keeps the two it needs. */
function withoutHopByHop(headers: IncomingHttpHeaders, upgrade: boolean): IncomingHttpHeaders {
  const listed = String(headers.connection ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase());
  const out: IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    const keep = upgrade && (name === "connection" || name === "upgrade");
    if (!keep && (HOP_BY_HOP.includes(name) || listed.includes(name))) continue;
    out[name] = value;
  }
  return out;
}

/** An address on the dev server's own origin as a path, so a redirect stays in the preview. */
function inPreview(address: string, port: number): string {
  try {
    const url = new URL(address);
    const own = ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"].includes(url.hostname);
    return own && Number(url.port || 80) === port ? pathOf(address) : address;
  } catch {
    return address;
  }
}

function pathOf(address: string): string {
  try {
    const url = new URL(address);
    return `${samePlace(url.pathname)}${url.search}${url.hash}`;
  } catch {
    return "/";
  }
}

/** One leading slash, so a path can't read as another site (`//evil.example`). */
function samePlace(pathname: string): string {
  return pathname.replace(/^[/\\]+/, "/");
}

function cookie(headers: IncomingHttpHeaders, name: string): string | undefined {
  for (const part of (headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}
