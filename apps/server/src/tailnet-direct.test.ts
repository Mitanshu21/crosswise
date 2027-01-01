import { createServer, type IncomingHttpHeaders, request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDirectServer,
  isTailnetAddress,
  tailnetAddress,
  tailnetIdentity,
} from "./tailnet-direct.js";

const IP = "100.80.1.2";
const PORT = 8787;
const access = { hosts: new Set(["mac.tail1234.ts.net", IP]), users: new Set(["mit@example.com"]) };
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/**
 * The fallback in front of a target that reports the headers it was given. Tests can't connect
 * from a tailnet address, so the socket is made to say it does.
 */
async function setup(from: string, login: string | undefined) {
  const seen: IncomingHttpHeaders[] = [];
  const upgrades: IncomingHttpHeaders[] = [];
  const target = createServer((req, res) => {
    seen.push(req.headers);
    res.end("in");
  });
  target.on("upgrade", (req, socket) => {
    upgrades.push(req.headers);
    socket.end("HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n");
  });
  const identify = vi.fn(async (_: string) => login);
  const server = createDirectServer(target, { address: IP, port: PORT, access, identify });
  server.prependListener("connection", (socket) =>
    Object.defineProperty(socket, "remoteAddress", { value: from }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const at = (server.address() as AddressInfo).port;
  const get = (headers: Record<string, string> = {}) =>
    new Promise<number>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: at, headers: { host: `${IP}:${PORT}`, ...headers } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("upgrade", (res, socket) => {
        socket.destroy();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
  return { get, seen, upgrades, identify };
}

describe("createDirectServer", () => {
  it("lets in a listed person's device, with the identity Tailscale gives", async () => {
    const { get, seen, identify } = await setup("::ffff:100.90.1.1", "Mit@Example.com");
    expect(await get()).toBe(200);
    expect(identify).toHaveBeenCalledWith("100.90.1.1");
    expect(seen[0]?.["tailscale-user-login"]).toBe("Mit@Example.com");
  });

  it("ignores an identity the sender claims", async () => {
    const claim = {
      "tailscale-user-login": "mit@example.com",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "localhost",
    };
    for (const login of ["someone@example.com", undefined]) {
      const { get, seen } = await setup("100.90.1.1", login);
      expect(await get(claim)).toBe(403);
      expect(seen).toEqual([]);
    }
    const { get, seen } = await setup("100.90.1.1", "mit@example.com");
    await get({ ...claim, "tailscale-user-login": "other@example.com" });
    expect(seen[0]).toMatchObject({ "tailscale-user-login": "mit@example.com" });
    expect(seen[0]?.["x-forwarded-host"]).toBeUndefined();
  });

  it("refuses a sender outside the tailnet without asking Tailscale", async () => {
    for (const from of ["192.168.1.9", "127.0.0.1", "100.63.0.1", "8.8.8.8"]) {
      const { get, identify } = await setup(from, "mit@example.com");
      expect(await get()).toBe(403);
      expect(identify).not.toHaveBeenCalled();
    }
  });

  it("refuses any Host but its own address and port", async () => {
    const { get } = await setup("100.90.1.1", "mit@example.com");
    for (const host of ["localhost", "evil.example", "mac.tail1234.ts.net", IP, `${IP}:8788`]) {
      expect(await get({ host })).toBe(403);
    }
  });

  it("holds WebSocket upgrades to the same rules", async () => {
    const upgrade = { connection: "upgrade", upgrade: "x" };
    const yes = await setup("100.90.1.1", "mit@example.com");
    expect(await yes.get(upgrade)).toBe(101);
    const no = await setup("100.90.1.1", "someone@example.com");
    expect(await no.get(upgrade)).toBe(403);
    expect(no.upgrades).toEqual([]);
  });
});

describe("tailnetIdentity", () => {
  const whois = (login: string, tags?: string[]) =>
    JSON.stringify({ Node: { Name: "x", Tags: tags }, UserProfile: { LoginName: login } });

  it("asks once per address for a while, then again", async () => {
    let now = 0;
    const run = vi.fn(async () => whois("mit@example.com"));
    const identify = tailnetIdentity(run, () => now);
    expect(await Promise.all([identify("100.90.1.1"), identify("100.90.1.1")])).toEqual([
      "mit@example.com",
      "mit@example.com",
    ]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(["whois", "--json", "100.90.1.1"]);
    now = 30_000;
    await identify("100.90.1.1");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("knows nobody for a tagged device, an unknown address or a bad answer", async () => {
    const answers = [
      async () => whois("tagged-devices", ["tag:server"]),
      async () => whois(""),
      async () => "{}",
      async () => "not json",
      async () => Promise.reject(new Error("peer not found")),
    ];
    for (const run of answers) expect(await tailnetIdentity(run)("100.90.1.1")).toBeUndefined();
  });
});

describe("tailnetAddress", () => {
  const status = (DNSName: string, TailscaleIPs: string[]) => async () =>
    JSON.stringify({ Self: { DNSName, TailscaleIPs } });
  const hosts = new Set(["mac.tail1234.ts.net"]);

  it("gives this machine's own IPv4 address, and only when the name is this machine's", async () => {
    const ips = ["fd7a:115c:a1e0::1", IP];
    expect(await tailnetAddress(hosts, status("Mac.tail1234.ts.net.", ips))).toBe(IP);
    await expect(tailnetAddress(hosts, status("other.tail1234.ts.net.", ips))).rejects.toThrow(
      "doesn't name this machine",
    );
    // Never a public or wildcard address, whatever the CLI says.
    await expect(
      tailnetAddress(hosts, status("mac.tail1234.ts.net.", ["0.0.0.0", "203.0.113.5"])),
    ).rejects.toThrow("no Tailscale IPv4");
  });

  it("knows the range", () => {
    expect(["100.64.0.0", "100.127.255.255"].every(isTailnetAddress)).toBe(true);
    expect(["100.63.0.1", "100.128.0.1", "10.0.0.1", "::1", ""].some(isTailnetAddress)).toBe(false);
  });
});
