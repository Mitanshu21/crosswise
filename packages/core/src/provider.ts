import type { Vendor } from "./events.js";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface CompletionRequest {
  system: string;
  messages: readonly ChatMessage[];
  maxTokens: number;
  signal?: AbortSignal;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface Completion {
  text: string;
  usage: Usage;
}

/** One vendor's model behind the smallest interface the core needs. Adapters live outside core. */
export interface ModelProvider {
  readonly vendor: Vendor;
  readonly model: string;
  complete(request: CompletionRequest): Promise<Completion>;
}
