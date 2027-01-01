import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "@crosswise/core";
import { ScriptedToolProvider } from "@crosswise/core/testing";
import { ProcessManager } from "@crosswise/shell";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHttpServer } from "./http.js";
import { tailnetAllowed } from "./origin.js";
import { createPreview } from "./preview.js";
import { createStaticSite } from "./static.js";
import { TaskService } from "./tasks.js";

const NAME = "mac.tail1234.ts.net";
const tailnet = { hosts: new Set([NAME]), users: new Set(["mit@example.com"]) };
let dir: string;
let app: string;
let preview: string;
const closers: Array<() => void> = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "crosswise-tailnet-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Crosswise</title>");
  const site = createStaticSite(dir);
  const bus = new EventBus();
  const tasks = new TaskService({
    bus,
    providers: {
      anthropic: new ScriptedToolProvider("anthropic", []),
      openai: new ScriptedToolProvider("openai", []),
    },
  });
  const processes = await ProcessManager.create({ projects: [dir] });
  const allowedHostnames = ["127.0.0.1", "localhost", NAME];
  const http = createHttpServer({
    bus,
    tasks,
    token: "t0ken",
    allowedHostnames,
    tailnet,
    ...(site ? { site } : {}),
  });
  const shown = createPreview({ processes, allowedHostnames, tailnet, token: "t0ken" });
  for (const server of [http.server, shown.server]) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => {
      server.closeAllConnections();
      server.close();
    });
  }
  app = `127.0.0.1:${(http.server.address() as AddressInfo).port}`;
  preview = `127.0.0.1:${(shown.server.address() as AddressInfo).port}`;
});
afterAll(() => {
  for (const close of closers) close();
  rmSync(dir, { recursive: true, force: true });
});

/** As `tailscale serve` passes a request on: the browser's Host, and the identity it adds. */
function viaServe(address: string, path: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const req = request(`http://${address}${path}`, { headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("through tailscale serve", () => {
  const auth = { authorization: "Bearer t0ken" };

  it("lets in only the people allowed, on the page, the API and the preview", async () => {
    const mit = { host: NAME, "tailscale-user-login": "Mit@Example.com" };
    expect(await viaServe(app, "/", mit)).toBe(200);
    expect(await viaServe(app, "/api/health", { ...mit, ...auth })).toBe(200);
    const other = { host: NAME, "tailscale-user-login": "someone@example.com" };
    expect(await viaServe(app, "/", other)).toBe(403);
    expect(await viaServe(app, "/api/health", { ...other, ...auth })).toBe(403);
    expect(await viaServe(preview, "/", other)).toBe(403);
    // Funnel and tagged devices come with no identity.
    expect(await viaServe(app, "/", { host: NAME })).toBe(403);
    expect(await viaServe(preview, "/", { host: NAME })).toBe(403);
    // The preview still needs its own pass after that.
    expect(await viaServe(preview, "/", mit)).toBe(401);
  });

  it("still needs the token from a tailnet person, and leaves this machine's own names alone", async () => {
    const mit = { host: NAME, "tailscale-user-login": "mit@example.com" };
    expect(await viaServe(app, "/api/health", mit)).toBe(401);
    expect(await viaServe(app, "/api/health", { host: app, ...auth })).toBe(200);
  });

  it("refuses a Serve request that names another host, or a tailnet name with a final dot", async () => {
    const serve = { "x-forwarded-proto": "https", "x-forwarded-host": NAME };
    // Funnel or a tagged device can set any Host, but Serve's own headers give it away.
    expect(await viaServe(app, "/", { host: "localhost", ...serve })).toBe(403);
    expect(await viaServe(app, "/api/health", { host: app, ...serve, ...auth })).toBe(403);
    expect(await viaServe(preview, "/", { host: "127.0.0.1", "x-forwarded-proto": "https" })).toBe(
      403,
    );
    expect(
      await viaServe(app, "/", {
        host: "localhost",
        ...serve,
        "tailscale-user-login": "mit@example.com",
      }),
    ).toBe(200);
    expect(await viaServe(app, "/", { host: `${NAME}.` })).toBe(403);
  });

  it("checks only requests that come through Serve or name the tailnet", () => {
    const req = (headers: Record<string, string>) => ({ headers }) as never;
    expect(tailnetAllowed(req({ host: `${NAME}:443` }), tailnet)).toBe(false);
    expect(
      tailnetAllowed(
        req({ host: "Mac.Tail1234.TS.net", "tailscale-user-login": "MIT@example.com" }),
        tailnet,
      ),
    ).toBe(true);
    expect(tailnetAllowed(req({ host: "localhost:8787" }), tailnet)).toBe(true);
    expect(tailnetAllowed(req({ host: NAME }), undefined)).toBe(true);
  });
});
