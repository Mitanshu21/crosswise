import { mkdtemp, rm } from "node:fs/promises";
import { get } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "@crosswise/core";
import { ScriptedToolProvider } from "@crosswise/core/testing";
import { ProcessManager } from "@crosswise/shell";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpServer } from "./http.js";
import { createPreview } from "./preview.js";
import { TaskService } from "./tasks.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function start(
  options: {
    token?: string;
    maxBufferedBytes?: number;
    maxPendingOutput?: number;
    maxBufferChars?: number;
  } = {},
) {
  const { maxBufferChars, ...httpOptions } = options;
  const dir = await mkdtemp(join(tmpdir(), "crosswise-procs-"));
  const processes = await ProcessManager.create({
    projects: [dir],
    killGraceMs: 200,
    ...(maxBufferChars ? { maxBufferChars } : {}),
  });
  const bus = new EventBus();
  const tasks = new TaskService({
    bus,
    providers: {
      anthropic: new ScriptedToolProvider("anthropic", []),
      openai: new ScriptedToolProvider("openai", []),
    },
  });
  const preview = createPreview({
    processes,
    ...(httpOptions.token ? { token: httpOptions.token } : {}),
  });
  const http = createHttpServer({
    bus,
    tasks,
    processes,
    preview,
    outputBatchMs: 20,
    ...httpOptions,
  });
  await new Promise<void>((resolve) => http.server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    await processes.stopAll();
    await rm(dir, { recursive: true, force: true });
  });
  cleanups.push(() => {
    http.server.closeAllConnections();
    http.server.close();
  });
  const { port } = http.server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}/api`, processes, dir };
}

/** Reads server-sent events until `until` returns true or the stream ends. */
async function read(response: Response, until: (events: Array<[string, unknown]>) => boolean) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("no body");
  const decoder = new TextDecoder();
  const events: Array<[string, unknown]> = [];
  let buffer = "";
  while (!until(events)) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const name = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (name && data) events.push([name, JSON.parse(data)]);
      end = buffer.indexOf("\n\n");
    }
  }
  await reader.cancel().catch(() => {});
  return events;
}

describe("processes over HTTP", () => {
  it("streams what a process printed so far, new output, then its exit", async () => {
    const { base, processes, dir } = await start();
    const p = processes.start("echo one; sleep 0.3; echo two; exit 4", dir);
    await new Promise((r) => setTimeout(r, 100));
    const events = await read(await fetch(`${base}/processes/${p.id}/output`), (e) =>
      e.some(([name]) => name === "exit"),
    );
    const output = events
      .filter(([name]) => name === "output")
      .map(([, data]) => (data as { data: string }).data)
      .join("");
    expect(output).toBe("one\ntwo\n");
    expect(events[0]).toEqual(["output", { data: "one\n", truncated: false, initial: true }]);
    expect(events.at(-1)).toMatchObject(["exit", { id: p.id, exitCode: 4 }]);
  });

  it("sends a finished process's output and exit, then ends the stream", async () => {
    const { base, processes, dir } = await start();
    const p = processes.start("echo done", dir);
    await processes.wait(p.id, 5000);
    const events = await read(await fetch(`${base}/processes/${p.id}/output`), () => false);
    expect(events.map(([name]) => name)).toEqual(["output", "exit"]);
  });

  it("joins output that arrives close together into fewer messages", async () => {
    const { base, processes, dir } = await start();
    const p = processes.start("sleep 0.2; for i in $(seq 1 200); do echo $i; done", dir);
    const events = await read(await fetch(`${base}/processes/${p.id}/output`), (e) =>
      e.some(([name]) => name === "exit"),
    );
    const outputs = events.filter(([name]) => name === "output");
    const text = outputs.map(([, data]) => (data as { data: string }).data).join("");
    expect(text.trim().split("\n")).toHaveLength(200);
    expect(outputs.length).toBeLessThan(20);
  });

  it("skips the oldest output for a client that can't keep up, and still sends the exit", async () => {
    const { base, processes, dir } = await start({
      maxBufferedBytes: 1000,
      maxPendingOutput: 5000,
    });
    const p = processes.start("sleep 0.3; yes 0123456789 | head -c 20000000; echo end", dir);
    const body = await new Promise<string>((resolve, reject) => {
      get(`${base}/processes/${p.id}/output`, (res) => {
        res.setEncoding("utf8");
        res.pause();
        let text = "";
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () => resolve(text));
        res.on("error", reject);
        // Reads nothing until the command is done, like a phone that lost signal.
        void processes.wait(p.id, 20_000).then(() => res.resume());
      }).on("error", reject);
    });
    expect(body).toContain('"skipped":true');
    expect(body).toContain("end\\n");
    expect(body).toMatch(/event: exit\ndata: .*"exitCode":0/);
    expect(body.length).toBeLessThan(2_000_000);
  }, 30_000);

  it("sends a client that reconnects only what it missed", async () => {
    const { base, processes, dir } = await start();
    const p = processes.start("echo one; sleep 0.4; echo two", dir);
    await new Promise((r) => setTimeout(r, 150));
    const first = await fetch(`${base}/processes/${p.id}/output`);
    const reader = first.body?.getReader();
    let text = "";
    let lastId: string | undefined;
    while (!lastId && reader) {
      text += new TextDecoder().decode((await reader.read()).value);
      lastId = /^id: (.*)$/m.exec(text)?.[1];
    }
    await reader?.cancel();
    expect(lastId).toBe(`${p.startedAt}-4`);
    const again = await read(
      await fetch(`${base}/processes/${p.id}/output`, {
        headers: { "last-event-id": lastId ?? "" },
      }),
      (e) => e.some(([name]) => name === "exit"),
    );
    expect(again.map(([name, data]) => [name, (data as { data?: string }).data])).toEqual([
      ["output", "two\n"],
      ["exit", undefined],
    ]);
    // The browser's own Last-Event-ID is newer than the `from` the stream was opened with.
    const both = await read(
      await fetch(`${base}/processes/${p.id}/output?from=${p.startedAt}-0`, {
        headers: { "last-event-id": `${p.startedAt}-4` },
      }),
      () => false,
    );
    expect(both.map(([, data]) => (data as { data?: string }).data)).toEqual(["two\n", undefined]);
    // Another process's position, as after a restart that reused the id, starts over.
    const fresh = await read(await fetch(`${base}/processes/${p.id}/output?from=1-4`), () => false);
    expect(fresh[0]).toEqual(["output", { data: "one\ntwo\n", truncated: false, initial: true }]);
  });

  it("adds what's kept after a gap when what the client missed is partly gone", async () => {
    const { base, processes, dir } = await start({ maxBufferChars: 200 });
    const p = processes.start("seq 1 1000", dir);
    await processes.wait(p.id, 5000);
    const events = await read(
      await fetch(`${base}/processes/${p.id}/output?from=${p.startedAt}-10`),
      () => false,
    );
    const first = events[0]?.[1] as { data: string; skipped?: boolean; initial?: boolean };
    expect(first.skipped).toBe(true);
    expect(first.initial).toBeUndefined();
    expect(first.data.length).toBe(200);
    expect(first.data.endsWith("1000\n")).toBe(true);
  });

  it("sends only the end of a long output at first, and says the rest wasn't kept", async () => {
    const { base, processes, dir } = await start({ maxPendingOutput: 100 });
    const p = processes.start("seq 1 1000", dir);
    await processes.wait(p.id, 5000);
    const events = await read(await fetch(`${base}/processes/${p.id}/output`), () => false);
    const first = events[0]?.[1] as { data: string; truncated: boolean };
    expect(first.truncated).toBe(true);
    expect(first.data.length).toBe(100);
    expect(first.data.endsWith("1000\n")).toBe(true);
  });

  it("lists processes, running first, stops one, and tells every stream", async () => {
    const { base, processes, dir } = await start();
    const done = processes.start("true", dir);
    await processes.wait(done.id, 5000);
    const stream = await fetch(`${base}/events`);
    const running = processes.start("sleep 30", dir);
    const list = (await (await fetch(`${base}/processes`)).json()) as Array<{ id: string }>;
    expect(list.map((p) => p.id)).toEqual([running.id, done.id]);
    const stopped = await fetch(`${base}/processes/${running.id}/stop`, { method: "POST" });
    expect(await stopped.json()).toMatchObject({ id: running.id, status: "exited" });
    const events = await read(stream, (e) =>
      e.some(
        ([name, data]) =>
          name === "processes" &&
          (data as { processes: Array<{ status: string }> }).processes.every(
            (p) => p.status === "exited",
          ),
      ),
    );
    expect(events[0]?.[0]).toBe("snapshot");
    const snapshot = events[0]?.[1] as { processes?: unknown[] } | undefined;
    expect(snapshot?.processes).toHaveLength(1);
  });

  it("answers 404 for unknown processes and needs the token, by query on the output stream", async () => {
    const { base, processes, dir } = await start({ token: "s3cret" });
    const auth = { authorization: "Bearer s3cret" };
    expect((await fetch(`${base}/processes/p99/output`, { headers: auth })).status).toBe(404);
    expect(
      (await fetch(`${base}/processes/p99/stop`, { method: "POST", headers: auth })).status,
    ).toBe(404);
    const p = processes.start("echo hi", dir);
    await processes.wait(p.id, 5000);
    expect((await fetch(`${base}/processes`)).status).toBe(401);
    expect((await fetch(`${base}/processes?token=s3cret`)).status).toBe(401);
    expect(
      (await fetch(`${base}/processes/${p.id}/stop?token=s3cret`, { method: "POST" })).status,
    ).toBe(401);
    expect((await fetch(`${base}/processes/${p.id}/output`)).status).toBe(401);
    expect((await fetch(`${base}/processes/${p.id}/output?token=wrong`)).status).toBe(401);
    const ok = await fetch(`${base}/processes/${p.id}/output?token=s3cret`);
    expect(ok.status).toBe(200);
    await ok.body?.cancel();
  });

  it("picks the dev server to preview, only one a command printed, with a pass when a token is set", async () => {
    const { base, processes, dir } = await start({ token: "s3cret" });
    const auth = { authorization: "Bearer s3cret", "content-type": "application/json" };
    const pick = (port: unknown) =>
      fetch(`${base}/preview`, { method: "POST", headers: auth, body: JSON.stringify({ port }) });
    expect(await (await fetch(`${base}/preview`, { headers: auth })).json()).toEqual({
      port: null,
    });
    expect((await pick("5173")).status).toBe(400);
    expect(await (await pick(5173)).json()).toEqual({
      error: "No running command serves port 5173",
    });
    const p = processes.start("echo 'ready on http://localhost:5173/'; sleep 30", dir);
    await vi.waitFor(() => expect(processes.get(p.id)?.ports).toEqual([5173]));
    const picked = (await (await pick(5173)).json()) as { port: number; ticket: string };
    expect(picked.port).toBe(5173);
    expect(picked.ticket).toMatch(/^[\w-]{32}$/);
    expect(await (await fetch(`${base}/preview`, { headers: auth })).json()).toEqual({
      port: 5173,
    });
    expect((await fetch(`${base}/preview`, { method: "POST" })).status).toBe(401);
  });
});
