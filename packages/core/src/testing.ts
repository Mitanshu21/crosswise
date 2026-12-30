import type { Vendor } from "./events.js";
import type {
  Completion,
  CompletionRequest,
  ModelProvider,
  StepRequest,
  StepResponse,
  ToolCall,
  ToolCallingProvider,
} from "./provider.js";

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

/** A tool-calling provider that answers each step from a script of turns. */
export class ScriptedToolProvider extends ScriptedProvider implements ToolCallingProvider {
  readonly stepRequests: StepRequest[] = [];
  readonly #turns: Array<{ text?: string; toolCalls?: ToolCall[] }>;

  constructor(
    vendor: Vendor,
    turns: ReadonlyArray<{ text?: string; toolCalls?: ToolCall[] }>,
    /** Replies for complete(), used when this provider reviews. */
    replies: readonly string[] = [],
  ) {
    super(vendor, replies);
    this.#turns = [...turns];
  }

  async step(request: StepRequest): Promise<StepResponse> {
    request.signal?.throwIfAborted();
    this.stepRequests.push({ ...request, messages: [...request.messages] });
    const next = this.#turns.shift();
    if (!next) throw new Error(`${this.vendor}: no scripted turn left`);
    const turn = {
      role: "assistant" as const,
      text: next.text ?? "",
      toolCalls: next.toolCalls ?? [],
    };
    return { turn: { ...turn, raw: turn }, usage: { ...this.tokensPerCall } };
  }
}
