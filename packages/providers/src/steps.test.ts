import Anthropic from "@anthropic-ai/sdk";
import type { TurnMessage } from "@crosswise/core";
import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { AnthropicProvider } from "./anthropic.js";
import { ProviderIncompleteError } from "./errors.js";
import { OpenAIProvider } from "./openai.js";

type Body = Record<string, unknown> & { messages?: unknown[]; input?: unknown[] };

/** A fetch that answers each request with the next reply and records request bodies. */
function sequenceFetch(replies: unknown[], bodies: Body[]) {
  return async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(replies.shift()), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

const tools = [
  {
    name: "list_prs",
    description: "Lists pull requests",
    inputSchema: { type: "object", properties: { state: { type: "string" } } },
  },
];

const claudeMessage = (content: unknown[], stop_reason = "tool_use") => ({
  id: "msg",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-6",
  content,
  stop_reason,
  stop_sequence: null,
  stop_details: null,
  usage: { input_tokens: 10, output_tokens: 5 },
});

describe("AnthropicProvider.step", () => {
  it("sends tools, returns tool calls and echoes the turn with tool results next step", async () => {
    const bodies: Body[] = [];
    const thinking = { type: "thinking", thinking: "", signature: "sig" };
    const toolUse = { type: "tool_use", id: "tu1", name: "list_prs", input: { state: "open" } };
    const provider = new AnthropicProvider({
      client: new Anthropic({
        apiKey: "test",
        maxRetries: 0,
        fetch: sequenceFetch(
          [
            claudeMessage([thinking, toolUse]),
            claudeMessage([{ type: "text", text: "2 open" }], "end_turn"),
          ],
          bodies,
        ),
      }),
    });

    const messages: TurnMessage[] = [{ role: "user", content: "My PRs?" }];
    const first = await provider.step({ system: "s", messages, tools, maxTokens: 100 });
    expect(first.turn.toolCalls).toEqual([
      { id: "tu1", name: "list_prs", input: { state: "open" } },
    ]);
    expect(bodies[0]?.tools).toEqual([
      {
        name: "list_prs",
        description: "Lists pull requests",
        input_schema: { type: "object", properties: { state: { type: "string" } } },
      },
    ]);

    messages.push(first.turn, {
      role: "tool",
      results: [{ callId: "tu1", content: "#1, #2", isError: false }],
    });
    const second = await provider.step({ system: "s", messages, tools, maxTokens: 100 });
    expect(second.turn).toMatchObject({ text: "2 open", toolCalls: [] });
    expect(bodies[1]?.messages).toEqual([
      { role: "user", content: "My PRs?" },
      { role: "assistant", content: [thinking, toolUse] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu1", content: "#1, #2", is_error: false }],
      },
    ]);
  });

  it("drops thinking and tool calls from before the last fallback block when echoing", async () => {
    const bodies: Body[] = [];
    const fallback = {
      type: "fallback",
      from: { model: "claude-opus-5-6" },
      to: { model: "claude-opus-4-8" },
      trigger: { type: "refusal", category: null },
    };
    const before = [
      { type: "thinking", thinking: "", signature: "a" },
      { type: "text", text: "Part" },
      { type: "tool_use", id: "old", name: "list_prs", input: {} },
    ];
    const after = [{ type: "tool_use", id: "new", name: "list_prs", input: {} }];
    const provider = new AnthropicProvider({
      client: new Anthropic({
        apiKey: "test",
        maxRetries: 0,
        fetch: sequenceFetch([claudeMessage([...before, fallback, ...after])], bodies),
      }),
    });
    const { turn } = await provider.step({
      system: "s",
      messages: [{ role: "user", content: "x" }],
      tools,
      maxTokens: 100,
    });
    expect(turn.toolCalls.map((c) => c.id)).toEqual(["new"]);
    expect((turn.raw as { content: unknown[] }).content).toEqual([
      { type: "text", text: "Part" },
      fallback,
      ...after,
    ]);
  });

  it("sends another vendor's turn as plain text", async () => {
    const bodies: Body[] = [];
    const provider = new AnthropicProvider({
      client: new Anthropic({
        apiKey: "test",
        maxRetries: 0,
        fetch: sequenceFetch([claudeMessage([{ type: "text", text: "ok" }], "end_turn")], bodies),
      }),
    });
    await provider.step({
      system: "s",
      messages: [
        { role: "user", content: "x" },
        { role: "assistant", text: "earlier", toolCalls: [], raw: { vendor: "openai", items: [] } },
        { role: "user", content: "y" },
      ],
      tools: [],
      maxTokens: 100,
    });
    expect(bodies[0]?.messages?.[1]).toEqual({ role: "assistant", content: "earlier" });
    expect(bodies[0]).not.toHaveProperty("tools");
  });

  it("rejects a turn cut off at max_tokens", async () => {
    const provider = new AnthropicProvider({
      client: new Anthropic({
        apiKey: "test",
        maxRetries: 0,
        fetch: sequenceFetch([claudeMessage([{ type: "text", text: "par" }], "max_tokens")], []),
      }),
    });
    await expect(
      provider.step({
        system: "s",
        messages: [{ role: "user", content: "x" }],
        tools,
        maxTokens: 5,
      }),
    ).rejects.toBeInstanceOf(ProviderIncompleteError);
  });
});

const gptResponse = (output: unknown[]) => ({
  id: "resp",
  object: "response",
  created_at: 0,
  model: "gpt-test",
  status: "completed",
  error: null,
  incomplete_details: null,
  output,
  usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
});

describe("OpenAIProvider.step", () => {
  it("sends function tools, parses calls and echoes reasoning and calls next step", async () => {
    const bodies: Body[] = [];
    const reasoning = { type: "reasoning", id: "rs1", summary: [], encrypted_content: "enc" };
    const fnCall = {
      type: "function_call",
      id: "fc1",
      call_id: "call1",
      name: "list_prs",
      arguments: '{"state":"open"}',
      status: "completed",
    };
    const message = {
      type: "message",
      id: "m1",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "2 open", annotations: [] }],
    };
    const provider = new OpenAIProvider({
      model: "gpt-test",
      client: new OpenAI({
        apiKey: "test",
        maxRetries: 0,
        fetch: sequenceFetch([gptResponse([reasoning, fnCall]), gptResponse([message])], bodies),
      }),
    });

    const messages: TurnMessage[] = [{ role: "user", content: "My PRs?" }];
    const first = await provider.step({ system: "s", messages, tools, maxTokens: 100 });
    expect(first.turn.toolCalls).toEqual([
      { id: "call1", name: "list_prs", input: { state: "open" } },
    ]);
    expect(bodies[0]).toMatchObject({
      store: false,
      include: ["reasoning.encrypted_content"],
      tools: [
        {
          type: "function",
          name: "list_prs",
          description: "Lists pull requests",
          parameters: tools[0]?.inputSchema,
          strict: false,
        },
      ],
    });

    messages.push(first.turn, {
      role: "tool",
      results: [{ callId: "call1", content: "#1, #2", isError: false }],
    });
    const second = await provider.step({ system: "s", messages, tools, maxTokens: 100 });
    expect(second.turn.text).toBe("2 open");
    expect(bodies[1]?.input).toEqual([
      { role: "user", content: "My PRs?" },
      reasoning,
      fnCall,
      { type: "function_call_output", call_id: "call1", output: "#1, #2" },
    ]);
  });

  it("passes malformed arguments on as the raw string and marks failed tool results", async () => {
    const bodies: Body[] = [];
    const fnCall = {
      type: "function_call",
      call_id: "c1",
      name: "list_prs",
      arguments: "{bad",
    };
    const provider = new OpenAIProvider({
      model: "gpt-test",
      client: new OpenAI({
        apiKey: "test",
        maxRetries: 0,
        fetch: sequenceFetch(
          [
            gptResponse([fnCall]),
            gptResponse([
              {
                type: "message",
                id: "m",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "sorry", annotations: [] }],
              },
            ]),
          ],
          bodies,
        ),
      }),
    });
    const messages: TurnMessage[] = [{ role: "user", content: "x" }];
    const first = await provider.step({ system: "s", messages, tools, maxTokens: 100 });
    expect(first.turn.toolCalls[0]?.input).toBe("{bad");
    messages.push(first.turn, {
      role: "tool",
      results: [{ callId: "c1", content: "invalid input", isError: true }],
    });
    await provider.step({ system: "s", messages, tools, maxTokens: 100 });
    expect(bodies[1]?.input?.at(-1)).toEqual({
      type: "function_call_output",
      call_id: "c1",
      output: "Error: invalid input",
    });
  });
});
