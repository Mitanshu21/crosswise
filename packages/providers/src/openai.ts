import type { Completion, CompletionRequest, ModelProvider } from "@crosswise/core";
import OpenAI from "openai";
import { ProviderIncompleteError, ProviderRefusalError } from "./errors.js";

/** Error codes that mean the model declined on policy grounds rather than failed. */
const POLICY_CODES: ReadonlySet<string> = new Set(["bio_policy", "misalignment_policy_violation"]);

export interface OpenAIProviderOptions {
  /** Defaults to a client that reads OPENAI_API_KEY. */
  client?: OpenAI;
  /** Required: pick the model your account has access to. */
  model: string;
}

/** GPT through the official SDK's Responses API. Requests are not stored on OpenAI's side. */
export class OpenAIProvider implements ModelProvider {
  readonly vendor = "openai" as const;
  readonly model: string;
  readonly #client: OpenAI;

  constructor({ client, model }: OpenAIProviderOptions) {
    if (!model) throw new Error("OpenAIProvider needs a model name");
    this.#client = client ?? new OpenAI();
    this.model = model;
  }

  async complete({ system, messages, maxTokens, signal }: CompletionRequest): Promise<Completion> {
    const response = await this.#client.responses.create(
      {
        model: this.model,
        instructions: system,
        input: messages.map(({ role, content }) => ({ role, content })),
        max_output_tokens: maxTokens,
        store: false,
      },
      signal ? { signal } : undefined,
    );

    if (response.error) {
      const { code, message } = response.error;
      if (POLICY_CODES.has(code)) throw new ProviderRefusalError("openai", message);
      throw new ProviderIncompleteError("openai", `failed: ${message}`);
    }
    // Only final-answer text counts; commentary messages are progress notes.
    let text = "";
    for (const item of response.output) {
      if (item.type !== "message") continue;
      for (const part of item.content) {
        if (part.type === "refusal") throw new ProviderRefusalError("openai", part.refusal);
        if (item.phase !== "commentary") text += part.text;
      }
    }
    if (response.status !== "completed") {
      throw new ProviderIncompleteError(
        "openai",
        response.incomplete_details?.reason ?? response.status ?? "unknown",
      );
    }
    if (!text) throw new ProviderIncompleteError("openai", "no text in the reply");
    // A missing count would let the task budget under-count, so treat it as a failed call.
    if (!response.usage) throw new ProviderIncompleteError("openai", "no token usage reported");

    return {
      text,
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      },
    };
  }
}
