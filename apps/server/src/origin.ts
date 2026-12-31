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
    hostname = new URL(`http://${host}`).hostname;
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
