import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { AnthropicProvider } from "./anthropic.js";
import { ProviderIncompleteError, ProviderRefusalError } from "./errors.js";
import { DEFAULT_OPENAI_MODEL, OpenAIProvider } from "./openai.js";

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/** A fetch that records the request and answers with fixed JSON. No network. */
function stubFetch(reply: unknown, captured: Captured[]) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    captured.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify(reply), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

const request = {
  system: "Be brief.",
  messages: [{ role: "user" as const, content: "Hi" }],
  maxTokens: 100,
};

const claudeReply = (overrides: Record<string, unknown> = {}) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-6",
  content: [
    { type: "thinking", thinking: "", signature: "s" },
    { type: "text", text: "Hello" },
    { type: "text", text: " there" },
  ],
  stop_reason: "end_turn",
  stop_sequence: null,
  stop_details: null,
  usage: {
    input_tokens: 10,
    output_tokens: 4,
    cache_creation_input_tokens: 2,
    cache_read_input_tokens: 3,
  },
  ...overrides,
});

const claude = (reply: unknown, captured: Captured[] = []) =>
  new AnthropicProvider({
    client: new Anthropic({ apiKey: "test", maxRetries: 0, fetch: stubFetch(reply, captured) }),
  });

const gptReply = (overrides: Record<string, unknown> = {}) => ({
  id: "resp_1",
  object: "response",
  created_at: 0,
  model: "gpt-test",
  status: "completed",
  error: null,
  incomplete_details: null,
  output: [
    {
      type: "message",
      id: "m1",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Hello there", annotations: [] }],
    },
  ],
  usage: {
    input_tokens: 7,
    output_tokens: 3,
    total_tokens: 10,
    input_tokens_details: { cached_tokens: 2, cache_write_tokens: 1 },
  },
  ...overrides,
});

const gpt = (reply: unknown, captured: Captured[] = []) =>
  new OpenAIProvider({
    model: "gpt-test",
    client: new OpenAI({ apiKey: "test", maxRetries: 0, fetch: stubFetch(reply, captured) }),
  });

describe("AnthropicProvider", () => {
  it("sends adaptive thinking, effort and refusal fallbacks, and joins the text blocks", async () => {
    const captured: Captured[] = [];
    const completion = await claude(claudeReply(), captured).complete(request);
    expect(completion).toEqual({
      text: "Hello there",
      usage: { inputTokens: 15, outputTokens: 4, cachedInputTokens: 3, cacheWriteTokens: 2 },
    });
    const [call] = captured;
    expect(call?.url).toMatch(/\/v1\/messages/);
    expect(call?.headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    expect(call?.body).toMatchObject({
      model: "claude-opus-5-6",
      max_tokens: 100,
      system: "Be brief.",
      messages: [{ role: "user", content: "Hi" }],
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
      fallbacks: "default",
    });
  });

  it("throws a refusal error with the explanation", async () => {
    const reply = claudeReply({
      content: [],
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: null, explanation: "Not allowed" },
    });
    await expect(claude(reply).complete(request)).rejects.toThrow(
      new ProviderRefusalError("anthropic", "Not allowed"),
    );
  });

  it("keeps only the answer after a fallback block", async () => {
    const reply = claudeReply({
      content: [
        { type: "text", text: "PARTIAL" },
        {
          type: "fallback",
          from: { model: "claude-opus-5-6" },
          to: { model: "claude-opus-4-8" },
          trigger: { type: "refusal", category: null },
        },
        { type: "text", text: "Answer" },
      ],
    });
    const completion = await claude(reply).complete(request);
    expect(completion.text).toBe("Answer");
  });

  it("throws when the reply has no text", async () => {
    const reply = claudeReply({ content: [{ type: "thinking", thinking: "", signature: "s" }] });
    await expect(claude(reply).complete(request)).rejects.toThrow(/no text/);
  });

  it("throws on pause_turn", async () => {
    const reply = claudeReply({ stop_reason: "pause_turn" });
    await expect(claude(reply).complete(request)).rejects.toThrow(/pause_turn/);
  });

  it("passes the abort signal to the SDK", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      claude(claudeReply()).complete({ ...request, signal: controller.signal }),
    ).rejects.toBeInstanceOf(Anthropic.APIUserAbortError);
  });

  it("throws when the answer was cut off", async () => {
    const reply = claudeReply({ stop_reason: "max_tokens" });
    await expect(claude(reply).complete(request)).rejects.toBeInstanceOf(ProviderIncompleteError);
  });
});

describe("OpenAIProvider", () => {
  it("sends instructions, input and the token cap without storing the response", async () => {
    const captured: Captured[] = [];
    const completion = await gpt(gptReply(), captured).complete(request);
    // Cached and cache-written input are part of the 7, priced apart.
    expect(completion).toEqual({
      text: "Hello there",
      usage: { inputTokens: 7, outputTokens: 3, cachedInputTokens: 2, cacheWriteTokens: 1 },
    });
    const [call] = captured;
    expect(call?.url).toMatch(/\/responses$/);
    expect(call?.body).toMatchObject({
      model: "gpt-test",
      instructions: "Be brief.",
      input: [{ role: "user", content: "Hi" }],
      max_output_tokens: 100,
      store: false,
    });
  });

  it("throws a refusal error", async () => {
    const reply = gptReply({
      output: [
        {
          type: "message",
          id: "m1",
          role: "assistant",
          status: "completed",
          content: [{ type: "refusal", refusal: "Can't help" }],
        },
      ],
    });
    await expect(gpt(reply).complete(request)).rejects.toThrow(
      new ProviderRefusalError("openai", "Can't help"),
    );
  });

  it("throws when the response is incomplete", async () => {
    const reply = gptReply({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
    });
    await expect(gpt(reply).complete(request)).rejects.toThrow(/max_output_tokens/);
  });

  it("reports a failed response as incomplete", async () => {
    const reply = gptReply({ status: "failed", error: { code: "server_error", message: "boom" } });
    await expect(gpt(reply).complete(request)).rejects.toThrow(
      new ProviderIncompleteError("openai", "failed: boom"),
    );
  });

  it("reports a policy failure as a refusal", async () => {
    const reply = gptReply({
      status: "failed",
      error: { code: "bio_policy", message: "Blocked" },
    });
    await expect(gpt(reply).complete(request)).rejects.toThrow(
      new ProviderRefusalError("openai", "Blocked"),
    );
  });

  it("reads only final-answer text, skipping reasoning and commentary", async () => {
    const reply = gptReply({
      output: [
        { type: "reasoning", id: "r1", summary: [] },
        {
          type: "message",
          id: "m0",
          role: "assistant",
          status: "completed",
          phase: "commentary",
          content: [{ type: "output_text", text: "Looking it up. ", annotations: [] }],
        },
        {
          type: "message",
          id: "m1",
          role: "assistant",
          status: "completed",
          phase: "final_answer",
          content: [{ type: "output_text", text: "Answer", annotations: [] }],
        },
      ],
    });
    expect((await gpt(reply).complete(request)).text).toBe("Answer");
  });

  it("treats a reply without token usage as a failed call", async () => {
    await expect(gpt(gptReply({ usage: null })).complete(request)).rejects.toThrow(/usage/);
  });

  it("passes the abort signal to the SDK", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      gpt(gptReply()).complete({ ...request, signal: controller.signal }),
    ).rejects.toBeInstanceOf(OpenAI.APIUserAbortError);
  });

  it("defaults to OpenAI's flagship model, and refuses an empty name", () => {
    const client = new OpenAI({ apiKey: "x" });
    expect(new OpenAIProvider({ client }).model).toBe("gpt-6.3-astra");
    expect(DEFAULT_OPENAI_MODEL).toBe("gpt-6.3-astra");
    expect(() => new OpenAIProvider({ model: " ", client })).toThrow();
  });
});
