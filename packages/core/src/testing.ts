import type { Vendor } from "./events.js";
import type { Completion, CompletionRequest, ModelProvider } from "./provider.js";

/** A provider that answers from a script and records every request. For tests and local demos. */
export class ScriptedProvider implements ModelProvider {
  readonly requests: CompletionRequest[] = [];
  readonly #replies: string[];

  constructor(
    readonly vendor: Vendor,
    replies: readonly string[],
    readonly model = `${vendor}-scripted`,
    readonly tokensPerCall = { inputTokens: 10, outputTokens: 5 },
  ) {
    this.#replies = [...replies];
  }

  async complete(request: CompletionRequest): Promise<Completion> {
    request.signal?.throwIfAborted();
    this.requests.push(request);
    const text = this.#replies.shift();
    if (text === undefined) throw new Error(`${this.vendor}: no scripted reply left`);
    return { text, usage: { ...this.tokensPerCall } };
  }
}
