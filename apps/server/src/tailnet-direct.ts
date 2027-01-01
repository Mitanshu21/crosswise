import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { type TailnetAccess, tailnetAllowed } from "./origin.js";

/** How long an answer about who owns an address is used again, so a page load asks once. */
const IDENTITY_MS = 30_000;

/** Runs the Tailscale CLI and resolves to its output. */
export type RunTailscale = (args: readonly string[]) => Promise<string>;

export const runTailscale: RunTailscale = (args) =>
  new Promise((resolve, reject) => {
    execFile("tailscale", [...args], { timeout: 5000, maxBuffer: 16 << 20 }, (error, stdout) => {
      if (!error) return resolve(stdout);
      // Not error.message, which repeats the command.
      const missing = error.code === "ENOENT";
      reject(new Error(missing ? "the tailscale command wasn't found" : "tailscale didn't answer"));
    });
  });

/** True for an IPv4 address Tailscale gives to devices, 100.64.0.0/10. */
export function isTailnetAddress(address: string): boolean {
  const match = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(address);
  return match !== null && Number(match[1]) >= 64 && Number(match[1]) <= 127;
}

/** This machine's Tailscale IPv4 address, checked to belong to one of `hosts`. */
export async function tailnetAddress(
  hosts: ReadonlySet<string>,
  run: RunTailscale = runTailscale,
): Promise<string> {
  const { Self } = JSON.parse(await run(["status", "--json"])) as {
    Self?: { DNSName?: string; TailscaleIPs?: string[] | null };
  };
  const name = (Self?.DNSName ?? "").toLowerCase().replace(/\.$/, "");
  if (!hosts.has(name)) throw new Error("CROSSWISE_TAILSCALE doesn't name this machine");
  const address = Self?.TailscaleIPs?.find(isTailnetAddress);
  if (!address) throw new Error("this machine has no Tailscale IPv4 address");
  return address;
}

/**
 * Says which person's device has a tailnet address, or undefined for one Tailscale doesn't know
 * and for a tagged device, which belongs to nobody. Errors count as unknown.
 */
export function tailnetIdentity(
  run: RunTailscale = runTailscale,
  now: () => number = Date.now,
): (address: string) => Promise<string | undefined> {
  const known = new Map<string, { login: Promise<string | undefined>; until: number }>();
  const ask = async (address: string) => {
    try {
      const { Node, UserProfile } = JSON.parse(await run(["whois", "--json", address])) as {
        Node?: { Tags?: string[] | null };
        UserProfile?: { LoginName?: string };
      };
      if (!Node || Node.Tags?.length) return undefined;
      return UserProfile?.LoginName || undefined;
    } catch {
      return undefined;
    }
  };
  return (address) => {
    const at = now();
    for (const [key, { until }] of known) if (until <= at) known.delete(key);
    const entry = known.get(address) ?? { login: ask(address), until: at + IDENTITY_MS };
    known.set(address, entry);
    return entry.login;
  };
}

export interface DirectOptions {
  /** The Tailscale address and port it listens on; a request must name exactly these. */
  address: string;
  port: number;
  /** Its `hosts` must include `address`, so `target` refuses what this didn't identify. */
  access: TailnetAccess;
  identify: (address: string) => Promise<string | undefined>;
}

/**
 * A way in by this machine's Tailscale address, for a device that can't look up its name.
 * `tailscale serve` answers only to the name, so this does Serve's part: it asks Tailscale whose
 * device the connection comes from, drops any identity the sender claims, and passes the request
 * to `target`, which checks the login and the token as for any other. The address is reached only
 * through the tailnet, which encrypts it; a sender without a known tailnet address is refused.
 */
export function createDirectServer(target: Server, options: DirectOptions): Server {
  const { address, port, access, identify } = options;
  const own = new URL(`http://${address}:${port}`).host;

  const admit = async (req: IncomingMessage): Promise<boolean> => {
    const from = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    if (!isTailnetAddress(from) || req.headers.host !== own) return false;
    const login = await identify(from);
    for (const name of Object.keys(req.headers)) {
      if (name.startsWith("tailscale-") || name.startsWith("x-forwarded-")) {
        delete req.headers[name];
      }
    }
    // As Serve marks a request, so every later check treats it as one from the tailnet.
    req.headers["x-forwarded-proto"] = "http";
    if (login) req.headers["tailscale-user-login"] = login;
    return tailnetAllowed(req, access);
  };

  const server = createServer(async (req, res) => {
    if (await admit(req)) target.emit("request", req, res);
    else res.writeHead(403).end("This device's Tailscale account may not use Crosswise");
  });
  // Without a listener Node answers an upgrade as a plain request, which is right for the app.
  if (target.listenerCount("upgrade") > 0) {
    server.on("upgrade", async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on("error", () => socket.destroy());
      if (await admit(req)) target.emit("upgrade", req, socket, head);
      else socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    });
  }
  return server;
}
