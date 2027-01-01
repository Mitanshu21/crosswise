import { describe, expect, it } from "vitest";
import { phoneStatus } from "./phone.js";

const status = (patch: Record<string, unknown> = {}) =>
  JSON.stringify({
    BackendState: "Running",
    Self: { DNSName: "mac.tail1234.ts.net.", UserID: 1 },
    Peer: {
      a: { HostName: "pixel-7", OS: "android", Online: true, UserID: 1 },
      b: { HostName: "iphone", OS: "iOS", Online: false, UserID: 1 },
      c: { HostName: "someone-elses-phone", OS: "android", Online: true, UserID: 2 },
      d: { HostName: "server", OS: "linux", Online: true, UserID: 1 },
    },
    ...patch,
  });
const serving = (proxy: string) =>
  JSON.stringify({
    TCP: { "443": { HTTPS: true } },
    Web: { "mac.tail1234.ts.net:443": { Handlers: { "/": { Proxy: proxy } } } },
  });
const tailnet = {
  name: "mac.tail1234.ts.net",
  port: 443,
  url: "https://mac.tail1234.ts.net/",
  ip: "100.101.102.103",
};

function fake(answers: Record<string, string | Error>) {
  const calls: string[][] = [];
  const run = async (args: readonly string[]) => {
    calls.push([...args]);
    const answer = answers[args.join(" ")];
    if (answer === undefined) throw new Error(`unexpected tailscale ${args.join(" ")}`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { run, calls };
}

describe("phoneStatus", () => {
  it("passes every step when Serve sends to this server, and lists only the person's phones", async () => {
    const { run, calls } = fake({
      "status --json": status(),
      "serve status --json": serving("http://127.0.0.1:8787"),
    });
    const check = phoneStatus({ port: 8787, token: true, tailnet, run });
    expect(await check()).toEqual({
      checks: [
        { step: "tailscale", ok: true },
        { step: "shared", ok: true },
        { step: "serve", ok: true, port: 443 },
        { step: "token", ok: true },
      ],
      name: "mac.tail1234.ts.net",
      url: "https://mac.tail1234.ts.net/",
      fallback: "http://100.101.102.103:8787/",
      phones: [
        { name: "pixel-7", os: "android", online: true },
        { name: "iphone", os: "ios", online: false },
      ],
    });
    // It only reads: nothing turns Serve or Funnel on.
    expect(calls).toEqual([
      ["status", "--json"],
      ["serve", "status", "--json"],
    ]);
  });

  it("says Tailscale is missing, or signed out, and stops there", async () => {
    const missing = fake({ "status --json": new Error("the tailscale command wasn't found") });
    const first = await phoneStatus({ port: 8787, token: false, run: missing.run })();
    expect(first.checks).toEqual([
      { step: "tailscale", ok: false, problem: "missing" },
      { step: "shared", ok: false },
      { step: "serve", ok: false, problem: "off", port: 443 },
      { step: "token", ok: false },
    ]);
    const out = fake({ "status --json": status({ BackendState: "NeedsLogin" }) });
    const second = await phoneStatus({ port: 8787, token: true, tailnet, run: out.run })();
    expect(second.checks[0]).toEqual({ step: "tailscale", ok: false, problem: "signed-out" });
    expect(second.checks[2]).toEqual({ step: "serve", ok: false, problem: "off", port: 443 });
    expect(out.calls).toEqual([["status", "--json"]]);
  });

  it("tells Serve being off from Serve sending somewhere else", async () => {
    const off = fake({ "status --json": status(), "serve status --json": "" });
    expect(
      (await phoneStatus({ port: 8787, token: true, tailnet, run: off.run })()).checks[2],
    ).toEqual({ step: "serve", ok: false, problem: "off", port: 443 });
    const other = fake({
      "status --json": status(),
      "serve status --json": serving("http://127.0.0.1:3000"),
    });
    expect(
      (await phoneStatus({ port: 8787, token: true, tailnet, run: other.run })()).checks[2],
    ).toEqual({ step: "serve", ok: false, problem: "other", port: 443 });
  });

  it("asks Tailscale again only after a few seconds", async () => {
    let at = 0;
    const { run, calls } = fake({
      "status --json": status(),
      "serve status --json": serving("http://127.0.0.1:8787"),
    });
    const check = phoneStatus({ port: 8787, token: true, tailnet, run, now: () => at });
    await check();
    at = 2000;
    await check();
    expect(calls).toHaveLength(2);
    at = 3000;
    await check();
    expect(calls).toHaveLength(4);
  });
});
