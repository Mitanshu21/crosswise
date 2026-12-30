import Anthropic from "@anthropic-ai/sdk";
import type { Completion, CompletionRequest, ModelProvider } from "@crosswise/core";
import { ProviderIncompleteError, ProviderRefusalError } from "./errors.js";

export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface AnthropicProviderOptions {
  /** Defaults to a client that reads ANTHROPIC_API_KEY or an `ant auth login` profile. */
  client?: Anthropic;
  model?: string;
  effort?: AnthropicEffort;
}

/** Claude through the official SDK, with adaptive thinking and server-side refusal fallbacks. */
export class AnthropicProvider implements ModelProvider {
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
    const response = await this.#client.beta.messages.create(
      {
        model: this.model,
        max_tokens: maxTokens,
        system,
        messages: messages.map(({ role, content }) => ({ role, content })),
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
    if (response.stop_reason !== "end_turn" && response.stop_reason !== "stop_sequence") {
      throw new ProviderIncompleteError("anthropic", response.stop_reason ?? "unknown");
    }

    // After a server-side fallback, only the blocks after the last `fallback` block are the answer.
    let text = "";
    for (const block of response.content) {
      if (block.type === "fallback") text = "";
      else if (block.type === "text") text += block.text;
    }
    if (!text) throw new ProviderIncompleteError("anthropic", "no text in the reply");
    const { usage } = response;
    return {
      text,
      usage: {
        inputTokens:
          usage.input_tokens +
          (usage.cache_creation_input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0),
        outputTokens: usage.output_tokens,
      },
    };
  }
}
