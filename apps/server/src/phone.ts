import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { type RunTailscale, runTailscale } from "./tailnet-direct.js";

/** The Mac app keeps its command inside the app, off the PATH, until `pnpm start --phone` adds it. */
const MAC_TAILSCALE = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

/** Tailscale's command on the PATH, or inside the Mac app. */
const findAndRun: RunTailscale = async (args) => {
  try {
    return await runTailscale(args);
  } catch (error) {
    if (process.platform !== "darwin" || !existsSync(MAC_TAILSCALE)) throw error;
    return new Promise((resolve, reject) =>
      execFile(MAC_TAILSCALE, [...args], { timeout: 5000, maxBuffer: 16 << 20 }, (failure, out) =>
        failure ? reject(new Error("tailscale didn't answer")) : resolve(out),
      ),
    );
  }
};

/** One step of getting Crosswise onto a phone, as the computer sees it now. */
export type PhoneCheck =
  | { step: "tailscale"; ok: boolean; problem?: "missing" | "signed-out" | "no-name" }
  | { step: "shared"; ok: boolean }
  | { step: "serve"; ok: boolean; problem?: "off" | "other" | "unknown"; port: number }
  | { step: "token"; ok: boolean };

export interface PhoneStatus {
  checks: PhoneCheck[];
  /** This computer's Tailscale name, when it has one. */
  name?: string;
  /** The link for the phone, when Crosswise is shared on the tailnet. */
  url?: string;
  /** The fallback link by Tailscale address, for a phone that can't look the name up. */
  fallback?: string;
  /** The person's phones and tablets on the tailnet, as Tailscale lists them. */
  phones: Array<{ name: string; os: "android" | "ios"; online: boolean }>;
  /**
   * Whether this page can turn phone access on or off itself (on the computer that runs
   * Crosswise, under `pnpm start`), and why turning it on last failed.
   */
  access?: { button: boolean; error?: string; port?: number };
}

export interface PhoneOptions {
  /** This server's port, which Serve must send to. */
  port: number;
  /** Set when Crosswise was started for the tailnet (CROSSWISE_TAILSCALE). */
  tailnet?: { name: string; port: number; url: string; ip?: string };
  token: boolean;
  run?: RunTailscale;
  now?: () => number;
}

interface TailscaleStatus {
  BackendState?: string;
  Self?: { DNSName?: string; UserID?: number };
  Peer?: Record<
    string,
    { HostName?: string; DNSName?: string; OS?: string; Online?: boolean; UserID?: number }
  >;
}

/** How long one look at Tailscale is used again, so a page that polls asks it rarely. */
const FRESH_MS = 3000;

/**
 * Checks each step of using Crosswise on a phone. It only reads Tailscale's state: it never turns
 * Serve or Funnel on or changes the tailnet.
 */
export function phoneStatus(options: PhoneOptions): () => Promise<PhoneStatus> {
  const run = options.run ?? findAndRun;
  const now = options.now ?? Date.now;
  let last: { at: number; value: Promise<PhoneStatus> } | undefined;
  const look = async (): Promise<PhoneStatus> => {
    const checks: PhoneCheck[] = [];
    const phones: PhoneStatus["phones"] = [];
    let status: TailscaleStatus | undefined;
    let missing = false;
    try {
      status = JSON.parse(await run(["status", "--json"])) as TailscaleStatus;
    } catch (error) {
      missing = error instanceof Error && error.message.includes("wasn't found");
    }
    const name = (status?.Self?.DNSName ?? "").toLowerCase().replace(/\.$/, "");
    if (!status) {
      checks.push({ step: "tailscale", ok: false, problem: missing ? "missing" : "signed-out" });
    } else if (status.BackendState !== "Running") {
      checks.push({ step: "tailscale", ok: false, problem: "signed-out" });
    } else if (!name.endsWith(".ts.net")) {
      checks.push({ step: "tailscale", ok: false, problem: "no-name" });
    } else {
      checks.push({ step: "tailscale", ok: true });
      for (const peer of Object.values(status.Peer ?? {})) {
        const os = peer.OS?.toLowerCase();
        if (os !== "android" && os !== "ios") continue;
        if (peer.UserID !== undefined && peer.UserID !== status.Self?.UserID) continue;
        phones.push({ name: peer.HostName ?? "A phone", os, online: peer.Online === true });
      }
    }
    const { tailnet } = options;
    checks.push({ step: "shared", ok: tailnet !== undefined });
    const servePort = tailnet?.port ?? 443;
    if (!tailnet || !checks[0]?.ok) {
      checks.push({ step: "serve", ok: false, problem: "off", port: servePort });
    } else {
      checks.push({ step: "serve", port: servePort, ...(await serve(run, tailnet, options.port)) });
    }
    checks.push({ step: "token", ok: options.token });
    return {
      checks,
      ...(name.endsWith(".ts.net") ? { name } : {}),
      ...(tailnet ? { url: tailnet.url } : {}),
      ...(tailnet?.ip ? { fallback: `http://${tailnet.ip}:${options.port}/` } : {}),
      phones,
    };
  };
  return () => {
    const at = now();
    if (!last || at - last.at >= FRESH_MS) last = { at, value: look() };
    return last.value;
  };
}

/** Whether Serve sends the app's port on the tailnet to this server, and nothing else there. */
async function serve(
  run: RunTailscale,
  tailnet: { name: string; port: number },
  port: number,
): Promise<{ ok: boolean; problem?: "off" | "other" | "unknown" }> {
  let config: {
    TCP?: Record<string, unknown>;
    Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  };
  try {
    const text = await run(["serve", "status", "--json"]);
    config = text.trim() ? JSON.parse(text) : {};
  } catch {
    return { ok: false, problem: "unknown" };
  }
  const web = config.Web?.[`${tailnet.name}:${tailnet.port}`];
  const proxy = web?.Handlers?.["/"]?.Proxy;
  if (proxy === `http://127.0.0.1:${port}`) return { ok: true };
  if (web || config.TCP?.[String(tailnet.port)]) return { ok: false, problem: "other" };
  return { ok: false, problem: "off" };
}
