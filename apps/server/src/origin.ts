import type { IncomingMessage } from "node:http";

export const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];

/**
 * The Host must be one of ours, and a browser's Origin must be this very address, port
 * included. A page on another site, or on another port of this machine, can't call the API,
 * even with a request that needs no preflight.
 */
export function trustedSource(req: IncomingMessage, hostnames: ReadonlySet<string>): boolean {
  const host = (req.headers.host ?? "").toLowerCase();
  let hostname = "";
  try {
    hostname = new URL(`http://${host}`).hostname.replace(/\.$/, "");
  } catch {
    return false;
  }
  if (!hostnames.has(hostname)) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    // Read the Host with the Origin's scheme, so default ports compare equal (x:443 and https://x).
    const from = new URL(origin);
    return from.host.toLowerCase() === new URL(`${from.protocol}//${host}`).host;
  } catch {
    return false;
  }
}

/** Requests that arrive through `tailscale serve` under these host names, from these people. */
export interface TailnetAccess {
  hosts: ReadonlySet<string>;
  /** Tailscale logins let in, lowercase. */
  users: ReadonlySet<string>;
}

/**
 * A request through `tailscale serve`, or to a tailnet host name, must come from one of the
 * people allowed. Serve always sets `X-Forwarded-Host` and `X-Forwarded-Proto`, keeps the
 * browser's Host, removes any `Tailscale-User-Login` the browser sent and sets it to the
 * signed-in person, and leaves it out for Funnel and tagged devices, so those are refused, also
 * when they send another Host. A request straight from this machine, with none of that, passes.
 */
export function tailnetAllowed(req: IncomingMessage, access: TailnetAccess | undefined): boolean {
  if (!access) return true;
  const { headers } = req;
  const proxied =
    headers["x-forwarded-host"] !== undefined || headers["x-forwarded-proto"] !== undefined;
  if (!proxied && !access.hosts.has(hostnameOf(headers.host))) return true;
  const login = headers["tailscale-user-login"];
  return typeof login === "string" && access.users.has(login.toLowerCase());
}

/** The Host's name, lowercase and without a final dot, or "" when it can't be read. */
function hostnameOf(host: string | undefined): string {
  try {
    return new URL(`http://${(host ?? "").toLowerCase()}`).hostname.replace(/\.$/, "");
  } catch {
    return "";
  }
}

/**
 * A request from a browser on this computer itself: to a loopback name, from a loopback address,
 * and not passed on by `tailscale serve`. Steps that change this computer's setup, such as which
 * AIs it uses or a restart, are taken only from here.
 */
export function fromThisComputer(req: IncomingMessage): boolean {
  const { headers } = req;
  if (headers["x-forwarded-host"] !== undefined || headers["x-forwarded-proto"] !== undefined) {
    return false;
  }
  if (headers["x-forwarded-for"] !== undefined || headers.forwarded !== undefined) return false;
  const address = req.socket.remoteAddress ?? "";
  const loopback = address === "::1" || /^(::ffff:)?127\./.test(address);
  return loopback && ["127.0.0.1", "localhost", "[::1]"].includes(hostnameOf(headers.host));
}
