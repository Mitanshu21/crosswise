import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { EventBus } from "@crosswise/core";
import { ScriptedToolProvider } from "@crosswise/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHttpServer } from "./http.js";
import { CONTENT_SECURITY_POLICY, contentSecurityPolicy, createStaticSite } from "./static.js";
import { TaskService } from "./tasks.js";

let root: string;
let base: string;
let close: () => void;
const script = `console.log(${JSON.stringify("x".repeat(4000))});`;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "crosswise-web-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "index.html"), "<!doctype html><title>Crosswise</title>");
  writeFileSync(join(root, "assets", "index-abc123.js"), script);
  writeFileSync(join(root, "favicon.ico"), Buffer.from([0, 0, 1, 0]));
  writeFileSync(join(root, "manifest.webmanifest"), '{"name":"Crosswise"}');
  writeFileSync(join(root, "sw.js"), "self.addEventListener('fetch', () => {});");
  writeFileSync(join(root, "assets", "index-abc123.js.map"), "{}");
  // Outside the site; nothing may reach it.
  writeFileSync(join(root, "..", "crosswise-secret.txt"), "secret");

  const site = createStaticSite(root);
  if (!site) throw new Error("no site");
  await site.ready;
  const bus = new EventBus();
  const tasks = new TaskService({
    bus,
    providers: {
      anthropic: new ScriptedToolProvider("anthropic", []),
      openai: new ScriptedToolProvider("openai", []),
    },
  });
  const http = createHttpServer({ bus, tasks, site, token: "t0ken" });
  await new Promise<void>((resolve) => http.server.listen(0, "127.0.0.1", resolve));
  const { port } = http.server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
  close = () => {
    http.server.closeAllConnections();
    http.server.close();
  };
});

afterAll(() => {
  close();
  rmSync(root, { recursive: true, force: true });
  rmSync(join(root, "..", "crosswise-secret.txt"), { force: true });
});

/** A raw request, so the test controls the exact path and headers (fetch would tidy them). */
function get(path: string, headers: Record<string, string> = {}, method = "GET") {
  return new Promise<{ status: number; headers: Record<string, string>; body: Buffer }>(
    (resolve, reject) => {
      const url = new URL(base);
      const req = request({ host: url.hostname, port: url.port, path, method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string>,
            body: Buffer.concat(chunks),
          }),
        );
      });
      req.on("error", reject);
      req.end();
    },
  );
}

describe("the built web app", () => {
  it("serves the page without a token, with a strict content policy and no caching", async () => {
    const res = await get("/");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.headers["content-security-policy"]).toBe(CONTENT_SECURITY_POLICY);
    expect(res.headers["cache-control"]).toBe("no-cache");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.body.toString()).toContain("<title>Crosswise</title>");
  });

  it("serves the install manifest and the offline worker without a token, never cached for long", async () => {
    const manifest = await get("/manifest.webmanifest");
    expect(manifest.status).toBe(200);
    expect(manifest.headers["content-type"]).toBe("application/manifest+json; charset=utf-8");
    expect(JSON.parse(manifest.body.toString())).toEqual({ name: "Crosswise" });
    const worker = await get("/sw.js");
    expect(worker.status).toBe(200);
    expect(worker.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    // A new worker must reach the phone on its next visit, not a year later.
    expect(worker.headers["cache-control"]).toBe("no-cache");
  });

  it("still needs the token for the API", async () => {
    expect((await get("/api/health")).status).toBe(401);
    expect((await get("/api/health", { authorization: "Bearer t0ken" })).status).toBe(200);
  });

  it("sends hashed assets compressed and cached for good", async () => {
    const br = await get("/assets/index-abc123.js", { "accept-encoding": "gzip, br" });
    expect(br.headers["content-encoding"]).toBe("br");
    expect(br.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(br.headers.vary).toBe("accept-encoding");
    expect(br.body.length).toBeLessThan(script.length / 10);
    expect(brotliDecompressSync(br.body).toString()).toBe(script);

    const gz = await get("/assets/index-abc123.js", { "accept-encoding": "gzip, br;q=0" });
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(gz.body).toString()).toBe(script);
    const prefersGzip = await get("/assets/index-abc123.js", {
      "accept-encoding": "br;q=0.1, gzip",
    });
    expect(prefersGzip.headers["content-encoding"]).toBe("gzip");

    // Each encoding is different bytes, so each has its own validator.
    expect(new Set([br.headers.etag, gz.headers.etag])).toHaveProperty("size", 2);

    const plain = await get("/assets/index-abc123.js");
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.headers.etag).not.toBe(br.headers.etag);
    expect(plain.body.toString()).toBe(script);
    expect(plain.headers["content-type"]).toBe("text/javascript; charset=utf-8");
  });

  it("answers a repeat visit with 304 Not Modified", async () => {
    const first = await get("/assets/index-abc123.js");
    const etag = first.headers.etag ?? "";
    expect(etag).toMatch(/^"[\w-]+"$/);
    const again = await get("/assets/index-abc123.js", { "if-none-match": `W/${etag}` });
    expect(again.status).toBe(304);
    expect(again.body.length).toBe(0);
    // A tag for another encoding's bytes doesn't match.
    const other = await get("/assets/index-abc123.js", {
      "if-none-match": etag,
      "accept-encoding": "br",
    });
    expect(other.status).toBe(200);
  });

  it("sends headers only for HEAD", async () => {
    const res = await get("/", {}, "HEAD");
    expect(res.status).toBe(200);
    expect(Number(res.headers["content-length"])).toBeGreaterThan(0);
    expect(res.body.length).toBe(0);
  });

  it("gives the app for page paths but 404 for missing files", async () => {
    expect((await get("/tasks/123")).body.toString()).toContain("<title>Crosswise</title>");
    expect((await get("/v1.2/tasks")).body.toString()).toContain("<title>Crosswise</title>");
    expect((await get("/assets/index-abc123.js.map")).status).toBe(404);
    expect((await get("/api")).status).toBe(401);
    expect((await get("/assets/missing-000.js")).status).toBe(404);
    expect((await get("/missing.png")).status).toBe(404);
    expect((await get("/", {}, "POST")).status).toBe(404);
  });

  it("never serves anything outside its folder", async () => {
    for (const path of [
      "/../crosswise-secret.txt",
      "/%2e%2e/crosswise-secret.txt",
      "/assets/..%2f..%2fcrosswise-secret.txt",
      "//crosswise-secret.txt",
    ]) {
      const res = await get(path);
      expect(res.body.toString()).not.toContain("secret");
    }
  });

  it("marks compressible files as varying by encoding before their copies are ready", async () => {
    const site = createStaticSite(root);
    let vary: unknown;
    const res = {
      writeHead: (_: number, headers: Record<string, unknown>) => {
        vary = headers.vary;
      },
      end: () => {},
    };
    const req = { method: "GET", headers: { "accept-encoding": "br" } };
    site?.serve(req as never, res as never, "/assets/index-abc123.js");
    expect(vary).toBe("accept-encoding");
    await site?.ready;
  });

  it("does not exist when there is no build", () => {
    expect(createStaticSite(join(root, "nope"))).toBeUndefined();
    expect(createStaticSite(join(root, "assets"))).toBeUndefined();
  });

  it("lets the app frame the preview's origin, and nothing else", () => {
    expect(contentSecurityPolicy(["http://127.0.0.1:8788", "http://localhost:8788"])).toBe(
      `${CONTENT_SECURITY_POLICY}; frame-src http://127.0.0.1:8788 http://localhost:8788`,
    );
    expect(contentSecurityPolicy()).toBe(CONTENT_SECURITY_POLICY);
    expect(contentSecurityPolicy([], ["https://mac.tail1234.ts.net"])).toBe(
      CONTENT_SECURITY_POLICY.replace(
        "connect-src 'self';",
        "connect-src 'self' https://mac.tail1234.ts.net;",
      ),
    );
    // The terminal is unreadable without inline styles; scripts never get the same.
    expect(CONTENT_SECURITY_POLICY).toContain("style-src 'self' 'unsafe-inline';");
    expect(CONTENT_SECURITY_POLICY).toContain("script-src 'self';");
    const site = createStaticSite(root, { frames: ["http://127.0.0.1:8788"] });
    const headers: Record<string, unknown> = {};
    const res = {
      writeHead: (_: number, h: Record<string, unknown>) => Object.assign(headers, h),
      end: () => {},
    };
    site?.serve({ method: "GET", headers: {} } as never, res as never, "/");
    expect(headers["content-security-policy"]).toBe(
      contentSecurityPolicy(["http://127.0.0.1:8788"]),
    );
  });
});
