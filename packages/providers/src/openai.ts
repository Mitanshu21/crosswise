import type {
  Completion,
  CompletionRequest,
  StepRequest,
  StepResponse,
  ToolCall,
  ToolCallingProvider,
  TurnMessage,
} from "@crosswise/core";
import OpenAI from "openai";
import type {
  FunctionTool,
  Response,
  ResponseInputItem,
} from "openai/resources/responses/responses";
import { ProviderIncompleteError, ProviderRefusalError } from "./errors.js";

/** Error codes that mean the model declined on policy grounds rather than failed. */
const POLICY_CODES: ReadonlySet<string> = new Set(["bio_policy", "misalignment_policy_violation"]);

/** Output item types sent back as input on the next step. */
const ECHO_TYPES: ReadonlySet<string> = new Set(["message", "function_call", "reasoning"]);

/** A turn's raw output, tagged so another vendor's turn is never sent back as GPT's. */
interface OwnRaw {
  vendor: "openai";
  items: ResponseInputItem[];
}

/**
 * OpenAI's flagship model on Dec 30, 2026, per its models page
 * (https://developers.openai.com/api/docs/models): Responses API, function calling, reasoning.
 */
export const DEFAULT_OPENAI_MODEL = "gpt-6.3-astra";

export interface OpenAIProviderOptions {
  /** Defaults to a client that reads OPENAI_API_KEY. */
  client?: OpenAI;
  /** Defaults to DEFAULT_OPENAI_MODEL. */
  model?: string;
}

/**
 * GPT through the official SDK's Responses API. Responses are not stored on OpenAI's side, so
 * reasoning comes back encrypted and is sent back with the next step.
 */
export class OpenAIProvider implements ToolCallingProvider {
  readonly vendor = "openai" as const;
  readonly model: string;
  readonly #client: OpenAI;

  constructor({ client, model = DEFAULT_OPENAI_MODEL }: OpenAIProviderOptions = {}) {
    if (!model.trim()) throw new Error("OpenAIProvider needs a model name");
    this.#client = client ?? new OpenAI();
    this.model = model;
  }

  async complete({ system, messages, maxTokens, signal }: CompletionRequest): Promise<Completion> {
    const response = await this.#create(system, messages.flatMap(toInput), [], maxTokens, signal);
    const { text } = readAnswer(response);
    if (!text) throw new ProviderIncompleteError("openai", "no text in the reply");
    return { text, usage: readUsage(response) };
  }

  async step({ system, messages, tools, maxTokens, signal }: StepRequest): Promise<StepResponse> {
    const definitions: FunctionTool[] = tools.map(({ name, description, inputSchema }) => ({
      type: "function",
      name,
      description,
      parameters: inputSchema,
      strict: false,
    }));
    const response = await this.#create(
      system,
      messages.flatMap(toInput),
      definitions,
      maxTokens,
      signal,
    );
    const { text, toolCalls } = readAnswer(response);
    if (!text && toolCalls.length === 0) {
      throw new ProviderIncompleteError("openai", "no text in the reply");
    }
    const items = response.output.filter((item) =>
      ECHO_TYPES.has(item.type),
    ) as ResponseInputItem[];
    return {
      turn: {
        role: "assistant",
        text,
        toolCalls,
        raw: { vendor: "openai", items } satisfies OwnRaw,
      },
      usage: readUsage(response),
    };
  }

  async #create(
    system: string,
    input: ResponseInputItem[],
    tools: FunctionTool[],
    maxTokens: number,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const response = await this.#client.responses.create(
      {
        model: this.model,
        instructions: system,
        input,
        ...(tools.length ? { tools } : {}),
        max_output_tokens: maxTokens,
        store: false,
        include: ["reasoning.encrypted_content"],
      },
      signal ? { signal } : undefined,
    );
    if (response.error) {
      const { code, message } = response.error;
      if (POLICY_CODES.has(code)) throw new ProviderRefusalError("openai", message);
      throw new ProviderIncompleteError("openai", `failed: ${message}`);
    }
    for (const item of response.output) {
      if (item.type !== "message") continue;
      for (const part of item.content) {
        if (part.type === "refusal") throw new ProviderRefusalError("openai", part.refusal);
      }
    }
    if (response.status !== "completed") {
      throw new ProviderIncompleteError(
        "openai",
        response.incomplete_details?.reason ?? response.status ?? "unknown",
      );
    }
    return response;
  }
}

function toInput(message: TurnMessage): ResponseInputItem[] {
  if ("toolCalls" in message) {
    const raw = message.raw as Partial<OwnRaw> | undefined;
    if (raw?.vendor === "openai" && raw.items) return raw.items;
    return [{ role: "assistant", content: message.text }];
  }
  if (message.role === "tool") {
    return message.results.map((result) => ({
      type: "function_call_output" as const,
      call_id: result.callId,
      output: result.isError ? `Error: ${result.content}` : result.content,
    }));
  }
  return [{ role: message.role, content: message.content }];
}

/** Final-answer text (commentary is progress notes) and function calls. */
function readAnswer(response: Response): { text: string; toolCalls: ToolCall[] } {
  let text = "";
  const toolCalls: ToolCall[] = [];
  for (const item of response.output) {
    if (item.type === "message" && item.phase !== "commentary") {
      for (const part of item.content) if (part.type === "output_text") text += part.text;
    } else if (item.type === "function_call") {
      toolCalls.push({ id: item.call_id, name: item.name, input: parseArguments(item.arguments) });
    }
  }
  return { text, toolCalls };
}

/** Arguments the model sent as malformed JSON are passed on as the raw string for the tool to reject. */
function parseArguments(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return json;
  }
}

/** A missing count would let the task budget under-count, so it is treated as a failed call. */
function readUsage(response: Response) {
  if (!response.usage) throw new ProviderIncompleteError("openai", "no token usage reported");
  const { input_tokens, output_tokens, input_tokens_details: details } = response.usage;
  return {
    inputTokens: input_tokens,
    outputTokens: output_tokens,
    cachedInputTokens: details?.cached_tokens ?? 0,
    cacheWriteTokens: details?.cache_write_tokens ?? 0,
  };
}
