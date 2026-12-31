import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessManager } from "@crosswise/shell";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPreview } from "./preview.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

/** A stand-in dev server: echoes what it was sent, redirects, and answers a WebSocket upgrade. */
const DEV_SERVER = `
const http = require("node:http");
let closed = 0;
const server = http.createServer((req, res) => {
  if (req.url === "/go") {
    res.writeHead(302, { location: "http://localhost:" + server.address().port + "/there?x=1" });
    return res.end();
  }
  if (req.url === "/away") {
    res.writeHead(302, { location: "http://localhost:" + server.address().port + "//evil.example/x" });
    return res.end();
  }
  if (req.url === "/strict") {
    res.writeHead(200, {
      "x-frame-options": "DENY",
      "content-security-policy": ["default-src 'self'; frame-ancestors 'none'", "script-src 'self'; FRAME-ANCESTORS 'self'"],
      "set-cookie": ["theirs=1; Path=/", "crosswise_preview=stolen; Path=/"],
    });
    return res.end("strict");
  }
  if (req.url === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: hi\\n\\n");
    return req.on("close", () => closed++);
  }
  if (req.url === "/closed") return res.end(String(closed));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ url: req.url, headers: req.headers }));
});
server.on("upgrade", (req, socket) => {
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nupgrade: websocket\\r\\nconnection: Upgrade\\r\\n\\r\\n");
  socket.write("origin=" + req.headers.origin + ";host=" + req.headers.host);
  socket.on("data", (d) => socket.write("echo:" + d));
});
server.listen(0, "127.0.0.1", () => console.log("  Local: http://localhost:" + server.address().port + "/"));
`;

async function setup(options: { token?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "crosswise-preview-"));
  await writeFile(join(dir, "dev.js"), DEV_SERVER);
  const processes = await ProcessManager.create({ projects: [dir], killGraceMs: 200 });
  const preview = createPreview({ processes, ...options });
  await new Promise<void>((resolve) => preview.server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    await processes.stopAll();
    await rm(dir, { recursive: true, force: true });
  });
  cleanups.push(() => {
    preview.server.closeAllConnections();
    preview.server.close();
  });
  const { port } = preview.server.address() as AddressInfo;
  const startDev = async () => {
    const p = processes.start(`exec ${JSON.stringify(process.execPath)} dev.js`, dir);
    await vi.waitFor(() => expect(processes.get(p.id)?.ports).toHaveLength(1));
    return { process: p, port: processes.get(p.id)?.ports[0] as number };
  };
  return { base: `http://127.0.0.1:${port}`, port, preview, processes, startDev };
}

/** A raw request, so headers like Host and Cookie are exactly what's given. */
function get(base: string, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>(
    (resolve, reject) => {
      const req = request(`${base}${path}`, { headers }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end();
    },
  );
}

describe("preview", () => {
  it("shows a dev server a command started, as it expects to be called", async () => {
    const { base, preview, startDev } = await setup();
    expect((await get(base, "/")).status).toBe(502);
    const dev = await startDev();
    preview.select(dev.port);
    const answer = await get(base, "/a?b=1", {
      origin: base,
      referer: `${base}/page`,
      cookie: "theirs=1; crosswise_preview=secret",
      "tailscale-user-login": "mit@example.com",
      "x-forwarded-for": "100.64.0.2",
    });
    expect(answer.status).toBe(200);
    const echoed = JSON.parse(answer.body);
    expect(echoed.url).toBe("/a?b=1");
    expect(echoed.headers).toMatchObject({
      host: `localhost:${dev.port}`,
      origin: `http://localhost:${dev.port}`,
      referer: `http://localhost:${dev.port}/page`,
      cookie: "theirs=1",
    });
    expect(echoed.headers["tailscale-user-login"]).toBeUndefined();
    expect(echoed.headers["x-forwarded-for"]).toBeUndefined();
    const redirect = await get(base, "/go");
    expect(redirect).toMatchObject({ status: 302, headers: { location: "/there?x=1" } });
  });

  it("passes no connection headers on, and keeps a redirect on this site", async () => {
    const { base, preview, startDev } = await setup();
    preview.select((await startDev()).port);
    const echoed = JSON.parse(
      (
        await get(base, "/", {
          connection: "keep-alive, x-hop",
          "x-hop": "1",
          "keep-alive": "timeout=5",
          "proxy-authorization": "Basic x",
          "x-kept": "yes",
        })
      ).body,
    );
    expect(echoed.headers["x-kept"]).toBe("yes");
    for (const name of ["x-hop", "keep-alive", "proxy-authorization"]) {
      expect(echoed.headers[name]).toBeUndefined();
    }
    expect((await get(base, "/away")).headers.location).toBe("/evil.example/x");
  });

  it("takes a form post from a page that sends no referrer, but no foreign origin", async () => {
    const { base, preview, startDev } = await setup();
    preview.select((await startDev()).port);
    const posted = await get(base, "/form", { origin: "null" });
    expect(posted.status).toBe(200);
    expect(JSON.parse(posted.body).headers.origin).toBe("null");
    expect((await get(base, "/form", { origin: "http://evil.example" })).status).toBe(403);
  });

  it("shows pages that refuse frames, and keeps its own cookie from the dev server", async () => {
    const { base, preview, startDev } = await setup();
    preview.select((await startDev()).port);
    const answer = await get(base, "/strict");
    expect(answer.body).toBe("strict");
    expect(answer.headers["x-frame-options"]).toBeUndefined();
    expect(answer.headers["content-security-policy"]).toBe("default-src 'self', script-src 'self'");
    expect(answer.headers["set-cookie"]).toEqual(["theirs=1; Path=/"]);
    const worker = await get(base, "/sw.js", { "service-worker": "script" });
    expect(worker.status).toBe(403);
  });

  it("ends the call to the dev server when the browser goes away", async () => {
    const { base, preview, startDev } = await setup();
    preview.select((await startDev()).port);
    const leave = new AbortController();
    const events = await fetch(`${base}/events`, { signal: leave.signal });
    const reader = events.body?.getReader();
    await reader?.read();
    leave.abort();
    await vi.waitFor(async () => expect((await get(base, "/closed")).body).toBe("1"));
  });

  it("never shows Crosswise's own ports, whatever a command prints", async () => {
    const { processes, startDev } = await setup();
    const dev = await startDev();
    const guarded = createPreview({ processes, reservedPorts: [dev.port] });
    expect(() => guarded.select(dev.port)).toThrow(/No running command serves port/);
  });

  it("refuses ports no running command printed, and stops when the command does", async () => {
    const { base, preview, processes, startDev } = await setup();
    expect(() => preview.select(22)).toThrow(/No running command serves port 22/);
    const dev = await startDev();
    preview.select(dev.port);
    expect(preview.target()).toBe(dev.port);
    await processes.stop(dev.process.id);
    expect(preview.target()).toBeUndefined();
    expect((await get(base, "/")).status).toBe(502);
  });

  it("refuses another host name, as a rebinding page would send", async () => {
    const { port, preview, startDev } = await setup();
    preview.select((await startDev()).port);
    const answer = await get(`http://127.0.0.1:${port}`, "/", { host: `evil.example:${port}` });
    expect(answer.status).toBe(403);
  });

  it("with a token, lets in only a browser that brought a ticket from the app", async () => {
    const { base, preview, startDev } = await setup({ token: "s3cret" });
    preview.select((await startDev()).port);
    expect((await get(base, "/")).status).toBe(401);
    expect((await get(base, "/?crosswise_ticket=made-up")).status).toBe(403);
    const ticket = preview.ticket() as string;
    const redeemed = await get(base, `/page?crosswise_ticket=${ticket}&x=1`);
    expect(redeemed).toMatchObject({ status: 303, headers: { location: "/page?x=1" } });
    const cookie = String((redeemed.headers["set-cookie"] as string[])[0]).split(";")[0] as string;
    expect(cookie).toMatch(/^crosswise_preview=/);
    expect((await get(base, "/page", { cookie })).status).toBe(200);
    // The same pass again: refused for a new browser, fine for the one already in.
    expect((await get(base, `/?crosswise_ticket=${ticket}`)).status).toBe(403);
    expect((await get(base, `/?crosswise_ticket=${ticket}`, { cookie })).status).toBe(303);
    // The dev server never sees the preview's own cookie.
    const echoed = JSON.parse((await get(base, "/", { cookie })).body);
    expect(echoed.headers.cookie).toBeUndefined();
  });

  it("passes a WebSocket through, as live reload uses, with the dev server's own origin", async () => {
    const { port, preview, startDev } = await setup();
    const dev = await startDev();
    preview.select(dev.port);
    const socket = connect(port, "127.0.0.1");
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      text += chunk;
      if (text.includes("host=") && !text.includes("echo:")) socket.write("hi");
    });
    socket.write(
      [
        "GET /ws HTTP/1.1",
        `host: 127.0.0.1:${port}`,
        `origin: http://127.0.0.1:${port}`,
        "upgrade: websocket",
        "connection: Upgrade",
        "",
        "",
      ].join("\r\n"),
    );
    await vi.waitFor(() => expect(text).toContain("echo:hi"));
    expect(text).toContain("101 Switching Protocols");
    expect(text).toContain(`origin=http://localhost:${dev.port};host=localhost:${dev.port}`);
    socket.destroy();
  });

  it("refuses a WebSocket without a ticket when a token is set", async () => {
    const { port, preview, startDev } = await setup({ token: "s3cret" });
    preview.select((await startDev()).port);
    const socket = connect(port, "127.0.0.1");
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      text += chunk;
    });
    socket.write(
      `GET /ws HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n`,
    );
    await vi.waitFor(() => expect(text).toContain("403"));
    socket.destroy();
  });
});
