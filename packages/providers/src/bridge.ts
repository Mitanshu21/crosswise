import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { StepRequest, ToolDefinition } from "@crosswise/core";

/** Protocol versions this server speaks, newest first. */
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY = 4 * 1024 * 1024;
/** Keeps a long call, such as one waiting for approval, from looking idle to the client. */
const PING_MS = 15_000;
/** How long `close` waits for calls that were given up to finish. */
const SETTLE_MS = 10_000;

export interface ToolBridge {
  /** The MCP endpoint, on this machine only. */
  url: string;
  /** Sent by the client as `Authorization: Bearer <token>`. */
  token: string;
  /** Stops the server and gives up on calls still running. */
  close(): Promise<void>;
}

type CallTool = NonNullable<StepRequest["callTool"]>;

interface Message {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: Record<string, unknown>;
}

/**
 * A Model Context Protocol server (Streamable HTTP, JSON-RPC over POST) offering `tools` to one
 * CLI agent for one step. Each call goes through `callTool`, so it gets the same checks and
 * approvals as any other. It listens on 127.0.0.1 only, needs a fresh random token, and refuses
 * any request a web page could send.
 */
export async function openToolBridge(
  tools: readonly ToolDefinition[],
  callTool: CallTool,
  { pingMs = PING_MS }: { pingMs?: number } = {},
): Promise<ToolBridge> {
  const token = randomBytes(32).toString("base64url");
  const expected = Buffer.from(`Bearer ${token}`);
  const calls = new AbortController();
  // Calls under way, by request id, so the client can cancel one and `close` can wait for them.
  const running = new Map<
    string | number | null,
    { cancel: AbortController; done: Promise<unknown> }
  >();
  const listed = tools.map(({ name, description, inputSchema, readOnly }) => ({
    name,
    description,
    inputSchema: { type: "object", ...inputSchema },
    annotations: { readOnlyHint: readOnly === true },
  }));
  let host = "";

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const auth = Buffer.from(req.headers.authorization ?? "");
    // No browser page may call it: it sends an Origin, and can't send this token.
    if (
      req.headers.origin !== undefined ||
      req.headers.host !== host ||
      auth.length !== expected.length ||
      !timingSafeEqual(auth, expected)
    ) {
      return void res.writeHead(403).end();
    }
    if (req.url !== "/mcp") return void res.writeHead(404).end();
    // No server-initiated stream and no sessions to end.
    if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end();

    let message: Message;
    try {
      message = JSON.parse(await readBody(req)) as Message;
    } catch {
      return reply(res, null, undefined, { code: -32700, message: "Parse error" }, 400);
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      return reply(res, null, undefined, { code: -32600, message: "Invalid request" }, 400);
    }
    // Notifications and responses need no answer.
    if (message.id === undefined || typeof message.method !== "string") {
      if (message.method === "notifications/cancelled") {
        const id = message.params?.requestId as string | number | undefined;
        running.get(id ?? null)?.cancel.abort(new Error("The agent cancelled the call"));
      }
      return void res.writeHead(202).end();
    }
    const { id, method, params = {} } = message;
    switch (method) {
      case "initialize": {
        const asked = String(params.protocolVersion ?? "");
        return reply(res, id, {
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "crosswise", version: "1.0.0" },
        });
      }
      case "ping":
        return reply(res, id, {});
      case "tools/list":
        return reply(res, id, { tools: listed });
      case "tools/call":
        return callAndReply(req, res, id, params);
      default:
        return reply(res, id, undefined, { code: -32601, message: `Unknown method ${method}` });
    }
  }

  /** Answers on an event stream, so a call that waits minutes for approval keeps its connection. */
  async function callAndReply(
    req: IncomingMessage,
    res: ServerResponse,
    id: string | number | null,
    params: Record<string, unknown>,
  ) {
    const name = params.name;
    if (typeof name !== "string" || !listed.some((tool) => tool.name === name)) {
      return reply(res, id, undefined, { code: -32602, message: `Unknown tool ${String(name)}` });
    }
    if (calls.signal.aborted) {
      return reply(res, id, {
        content: [{ type: "text", text: "The step is over" }],
        isError: true,
      });
    }
    if (running.has(id)) {
      return reply(res, id, undefined, { code: -32600, message: "That request id is in use" });
    }
    const stream = String(req.headers.accept).includes("text/event-stream");
    if (stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.flushHeaders();
    }
    const ping = stream ? setInterval(() => res.write(": ping\n\n"), pingMs) : undefined;
    // The client cancelling or hanging up gives up on the call, as does the bridge closing.
    const cancel = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) cancel.abort(new Error("The agent hung up"));
    });
    const done = callTool(
      { name, input: params.arguments ?? {} },
      AbortSignal.any([calls.signal, cancel.signal]),
    );
    running.set(id, { cancel, done });
    try {
      const result = await done;
      const body = { content: [{ type: "text", text: result.content }], isError: result.isError };
      if (stream) {
        res.end(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: body })}\n\n`,
        );
      } else reply(res, id, body);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      const body = { content: [{ type: "text", text: why }], isError: true };
      if (stream) {
        res.end(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: body })}\n\n`,
        );
      } else reply(res, id, body);
    } finally {
      clearInterval(ping);
      if (running.get(id)?.done === done) running.delete(id);
    }
  }

  // Longer than an HTTP client's pool keeps a connection, so none reuses one this just closed.
  server.keepAliveTimeout = 600_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  host = `127.0.0.1:${port}`;
  return {
    url: `http://${host}/mcp`,
    token,
    close: async () => {
      calls.abort(new Error("The agent finished"));
      // So nothing a given-up call does lands after the step's result is read.
      const settled = Promise.allSettled([...running.values()].map((call) => call.done));
      await Promise.race([
        settled,
        new Promise((resolve) => setTimeout(resolve, SETTLE_MS).unref()),
      ]);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function reply(
  res: ServerResponse,
  id: string | number | null | undefined,
  result: unknown,
  error?: { code: number; message: string },
  status = 200,
): void {
  const body = error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result };
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("Body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
