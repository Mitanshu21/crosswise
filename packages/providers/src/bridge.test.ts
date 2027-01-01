import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openToolBridge, type ToolBridge } from "./bridge.js";

const tools = [
  {
    name: "read_file",
    description: "Reads a file",
    inputSchema: { properties: { path: { type: "string" } } },
    readOnly: true,
  },
  { name: "run_command", description: "Runs a command", inputSchema: { properties: {} } },
];

const open: ToolBridge[] = [];
afterEach(async () => {
  for (const bridge of open.splice(0)) await bridge.close();
});

async function bridgeWith(callTool: Parameters<typeof openToolBridge>[1], pingMs?: number) {
  const bridge = await openToolBridge(tools, callTool, pingMs ? { pingMs } : {});
  open.push(bridge);
  return bridge;
}

/** The official MCP client, as Claude Code uses it. */
async function connect(bridge: ToolBridge) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(bridge.url), {
      requestInit: { headers: { authorization: `Bearer ${bridge.token}` } },
    }),
  );
  return client;
}

const post = (bridge: ToolBridge, headers: Record<string, string>, body = "{}") =>
  fetch(bridge.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });

describe("tool bridge", () => {
  it("lists the tools, marks the read-only ones, and runs a call through callTool", async () => {
    const callTool = vi.fn(async () => ({ callId: "c1", content: "hello\n", isError: false }));
    const client = await connect(await bridgeWith(callTool));
    const { tools: listed } = await client.listTools();
    expect(listed.map((t) => [t.name, t.annotations?.readOnlyHint])).toEqual([
      ["read_file", true],
      ["run_command", false],
    ]);
    expect(listed[0]?.inputSchema).toMatchObject({ type: "object" });
    const result = await client.callTool({ name: "read_file", arguments: { path: "a.txt" } });
    expect(result).toEqual({ content: [{ type: "text", text: "hello\n" }], isError: false });
    expect(callTool).toHaveBeenCalledWith(
      { name: "read_file", input: { path: "a.txt" } },
      expect.any(AbortSignal),
    );
    await client.close();
  });

  it("passes on a tool's error, and refuses a tool it doesn't offer", async () => {
    const client = await connect(
      await bridgeWith(async () => ({ callId: "c", content: "declined", isError: true })),
    );
    expect(await client.callTool({ name: "run_command", arguments: {} })).toMatchObject({
      isError: true,
      content: [{ text: "declined" }],
    });
    await expect(client.callTool({ name: "rm_rf", arguments: {} })).rejects.toThrow(/rm_rf/);
    await client.close();
  });

  it("keeps a long call alive while it waits, then answers it", async () => {
    let finish = (_: string) => {};
    const bridge = await bridgeWith(
      () =>
        new Promise((resolve) => {
          finish = (text) => resolve({ callId: "c", content: text, isError: false });
        }),
      20,
    );
    const response = await post(
      bridge,
      { authorization: `Bearer ${bridge.token}`, accept: "application/json, text/event-stream" },
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "run_command" },
      }),
    );
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body?.getReader();
    let text = "";
    while (!text.includes(": ping"))
      text += new TextDecoder().decode((await reader?.read())?.value);
    finish("approved and ran");
    while (!text.includes('"id":7'))
      text += new TextDecoder().decode((await reader?.read())?.value);
    expect(text).toContain('"text":"approved and ran"');
  });

  it("gives up on a call when the client hangs up or the bridge closes", async () => {
    const signals: AbortSignal[] = [];
    const bridge = await bridgeWith(
      (_call, signal) =>
        new Promise((_, reject) => {
          if (signal) signals.push(signal);
          signal?.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    const call = (id: number, init: RequestInit = {}) =>
      fetch(bridge.url, {
        method: "POST",
        headers: { authorization: `Bearer ${bridge.token}`, accept: "text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "run_command" },
        }),
        ...init,
      });
    const hangUp = new AbortController();
    const first = await call(1, { signal: hangUp.signal });
    expect(first.status).toBe(200);
    hangUp.abort();
    await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true));
    const second = await call(2);
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    await bridge.close();
    open.length = 0;
    expect(signals[1]?.aborted).toBe(true);
    await second.text().catch(() => {});
  });

  it("gives up on a call the client cancels, and waits for given-up calls when closing", async () => {
    const signals: AbortSignal[] = [];
    let finished = false;
    const bridge = await bridgeWith(
      (_call, signal) =>
        new Promise((_, reject) => {
          if (signal) signals.push(signal);
          signal?.addEventListener("abort", () =>
            setTimeout(() => {
              finished = true;
              reject(signal.reason);
            }, 50),
          );
        }),
    );
    const auth = { authorization: `Bearer ${bridge.token}` };
    const pending = post(
      bridge,
      { ...auth, accept: "text/event-stream" },
      JSON.stringify({
        jsonrpc: "2.0",
        id: "a1",
        method: "tools/call",
        params: { name: "run_command" },
      }),
    );
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const cancelled = { method: "notifications/cancelled", params: { requestId: "a1" } };
    expect(
      (await post(bridge, auth, JSON.stringify({ jsonrpc: "2.0", ...cancelled }))).status,
    ).toBe(202);
    expect(signals[0]?.aborted).toBe(true);
    expect(await (await pending).text()).toContain("The agent cancelled the call");
    const second = post(
      bridge,
      { ...auth, accept: "text/event-stream" },
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "run_command" },
      }),
    );
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    finished = false;
    await bridge.close();
    open.length = 0;
    expect(finished).toBe(true);
    await second.then((r) => r.text()).catch(() => {});
  });

  it("refuses a request id already in use, and calls made once the step is over", async () => {
    const callTool = vi.fn(
      (_call: unknown, signal?: AbortSignal) =>
        new Promise<{ callId: string; content: string; isError: boolean }>((_, reject) => {
          // Takes a moment to stop, so the bridge is still closing when the late call comes.
          signal?.addEventListener("abort", () => setTimeout(() => reject(signal.reason), 100));
        }),
    );
    const bridge = await openToolBridge(tools, callTool);
    const auth = { authorization: `Bearer ${bridge.token}` };
    const call = (id: number) =>
      JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "read_file" } });
    const first = post(bridge, auth, call(5));
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledTimes(1));
    expect(await (await post(bridge, auth, call(5))).json()).toMatchObject({
      error: { code: -32600 },
    });
    const closing = bridge.close();
    const late = await (await post(bridge, auth, call(6))).json();
    expect(late).toMatchObject({
      result: { isError: true, content: [{ text: "The step is over" }] },
    });
    expect(callTool).toHaveBeenCalledTimes(1);
    await closing;
    await first.catch(() => {});
  });

  it("refuses requests without the token, from a web page, or to another host name", async () => {
    const bridge = await bridgeWith(async () => ({ callId: "c", content: "", isError: false }));
    const ok = `Bearer ${bridge.token}`;
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect((await post(bridge, {}, init)).status).toBe(403);
    expect((await post(bridge, { authorization: "Bearer nope" }, init)).status).toBe(403);
    expect(
      (await post(bridge, { authorization: ok, origin: "http://evil.example" }, init)).status,
    ).toBe(403);
    const port = new URL(bridge.url).port;
    const rebound = await fetch(`http://localhost:${port}/mcp`, {
      method: "POST",
      headers: { authorization: ok },
      body: init,
    });
    expect(rebound.status).toBe(403);
    expect((await fetch(bridge.url, { headers: { authorization: ok } })).status).toBe(405);
    expect((await post(bridge, { authorization: ok }, "not json")).status).toBe(400);
    const answer = await post(bridge, { authorization: ok }, init);
    expect(await answer.json()).toMatchObject({ result: { protocolVersion: "2025-11-25" } });
  });

  it("answers the protocol version the client asks for when it knows it", async () => {
    const bridge = await bridgeWith(async () => ({ callId: "c", content: "", isError: false }));
    const ask = (protocolVersion: string) =>
      post(
        bridge,
        { authorization: `Bearer ${bridge.token}` },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion },
        }),
      ).then((r) => r.json());
    expect(await ask("2025-03-26")).toMatchObject({ result: { protocolVersion: "2025-03-26" } });
    expect(await ask("2099-01-01")).toMatchObject({ result: { protocolVersion: "2025-11-25" } });
  });
});
