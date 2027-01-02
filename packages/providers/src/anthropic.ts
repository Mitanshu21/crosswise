import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlock,
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type {
  Completion,
  CompletionRequest,
  StepRequest,
  StepResponse,
  ToolCall,
  ToolCallingProvider,
  TurnMessage,
  Usage,
} from "@crosswise/core";
import { ProviderIncompleteError, ProviderRefusalError } from "./errors.js";

export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface AnthropicProviderOptions {
  /** Defaults to a client that reads ANTHROPIC_API_KEY or an `ant auth login` profile. */
  client?: Anthropic;
  model?: string;
  effort?: AnthropicEffort;
}

/** A turn's raw content, tagged so another vendor's turn is never sent back as Claude's. */
interface OwnRaw {
  vendor: "anthropic";
  content: BetaContentBlockParam[];
}

/** Block types echoed from before the last fallback block; the rest is dropped there. */
const ECHO_BEFORE_FALLBACK = new Set(["text", "fallback"]);

/** Claude through the official SDK, with adaptive thinking and server-side refusal fallbacks. */
export class AnthropicProvider implements ToolCallingProvider {
  readonly vendor = "anthropic" as const;
  readonly model: string;
  readonly #client: Anthropic;
  readonly #effort: AnthropicEffort;

  constructor({
    client,
    model = "claude-opus-5-6",
    effort = "medium",
  }: AnthropicProviderOptions = {}) {
    this.#client = client ?? new Anthropic();
    this.model = model;
    this.#effort = effort;
  }

  async complete({ system, messages, maxTokens, signal }: CompletionRequest): Promise<Completion> {
    const response = await this.#create(system, messages.map(toParam), [], maxTokens, signal);
    if (response.stop_reason !== "end_turn" && response.stop_reason !== "stop_sequence") {
      throw new ProviderIncompleteError("anthropic", response.stop_reason ?? "unknown");
    }
    const { text } = readAnswer(response.content);
    if (!text) throw new ProviderIncompleteError("anthropic", "no text in the reply");
    return { text, usage: readUsage(response) };
  }

  async step({ system, messages, tools, maxTokens, signal }: StepRequest): Promise<StepResponse> {
    const definitions = tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      input_schema: { type: "object" as const, ...inputSchema },
    }));
    const response = await this.#create(
      system,
      messages.map(toParam),
      definitions,
      maxTokens,
      signal,
    );
    const stop = response.stop_reason;
    if (stop !== "end_turn" && stop !== "stop_sequence" && stop !== "tool_use") {
      throw new ProviderIncompleteError("anthropic", stop ?? "unknown");
    }
    const { text, toolCalls } = readAnswer(response.content);
    if (!text && toolCalls.length === 0) {
      throw new ProviderIncompleteError("anthropic", "no text in the reply");
    }
    return {
      turn: {
        role: "assistant",
        text,
        toolCalls,
        raw: { vendor: "anthropic", content: echoContent(response.content) } satisfies OwnRaw,
      },
      usage: readUsage(response),
    };
  }

  async #create(
    system: string,
    messages: BetaMessageParam[],
    tools: Array<{ name: string; description: string; input_schema: { type: "object" } }>,
    maxTokens: number,
    signal: AbortSignal | undefined,
  ): Promise<BetaMessage> {
    const response = await this.#client.beta.messages.create(
      {
        model: this.model,
        max_tokens: maxTokens,
        system,
        messages,
        ...(tools.length ? { tools } : {}),
        thinking: { type: "adaptive" },
        output_config: { effort: this.#effort },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      },
      signal ? { signal } : undefined,
    );
    if (response.stop_reason === "refusal") {
      const details = response.stop_details;
      const explanation = details?.type === "refusal" ? details.explanation : null;
      throw new ProviderRefusalError("anthropic", explanation ?? "");
    }
    return response;
  }
}

function toParam(message: TurnMessage): BetaMessageParam {
  if ("toolCalls" in message) {
    const raw = message.raw as Partial<OwnRaw> | undefined;
    return {
      role: "assistant",
      content: raw?.vendor === "anthropic" && raw.content ? raw.content : message.text,
    };
  }
  switch (message.role) {
    case "user":
    case "assistant":
      return { role: message.role, content: message.content };
    case "tool":
      return {
        role: "user",
        content: message.results.map((result) => ({
          type: "tool_result" as const,
          tool_use_id: result.callId,
          content: result.content,
          is_error: result.isError,
        })),
      };
  }
}

/** Text and tool calls from the blocks after the last fallback block: that model's answer. */
function readAnswer(content: readonly BetaContentBlock[]): { text: string; toolCalls: ToolCall[] } {
  let text = "";
  let toolCalls: ToolCall[] = [];
  for (const block of content) {
    if (block.type === "fallback") {
      text = "";
      toolCalls = [];
    } else if (block.type === "text") {
      text += block.text;
    } else if (block.type === "tool_use") {
      toolCalls.push({ id: block.id, name: block.name, input: block.input });
    }
  }
  return { text, toolCalls };
}

/**
 * The assistant content to send back next step: unchanged, except that before the last fallback
 * block only text and fallback blocks are kept, as the API's fallback rules require.
 */
function echoContent(content: readonly BetaContentBlock[]): BetaContentBlockParam[] {
  const last = content.findLastIndex((block) => block.type === "fallback");
  return content.filter(
    (block, i) => i >= last || ECHO_BEFORE_FALLBACK.has(block.type),
  ) as BetaContentBlockParam[];
}

function readUsage({ usage }: BetaMessage): Usage {
  return {
    inputTokens:
      usage.input_tokens +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0),
    outputTokens: usage.output_tokens,
    cachedInputTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
  };
}
