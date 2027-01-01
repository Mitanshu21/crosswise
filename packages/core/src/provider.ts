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

/** JSON Schema for a tool's input. */
export type JsonSchema = Record<string, unknown>;

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Changes nothing, so it runs without asking. */
  readOnly?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Parsed arguments; validate before use, models can send anything. */
  input: unknown;
}

export interface AssistantTurn {
  role: "assistant";
  text: string;
  toolCalls: ToolCall[];
  /**
   * The vendor's own content, sent back unchanged on the next step to the same provider.
   * A conversation with tool calls stays on one provider; replaying it to another is unsupported.
   */
  raw: unknown;
}

export interface ToolResult {
  callId: string;
  content: string;
  isError: boolean;
}

export interface ToolResultsMessage {
  role: "tool";
  results: ToolResult[];
}

export type TurnMessage = ChatMessage | AssistantTurn | ToolResultsMessage;

export interface StepRequest {
  system: string;
  messages: readonly TurnMessage[];
  tools: readonly ToolDefinition[];
  maxTokens: number;
  signal?: AbortSignal;
  /**
   * Runs one tool call through the same checks and approvals as a returned one. For a provider
   * that runs its own tool loop, such as a CLI agent, and so returns no tool calls. Aborting
   * `signal` gives up on the call.
   */
  callTool?: (call: { name: string; input: unknown }, signal?: AbortSignal) => Promise<ToolResult>;
}

export interface StepResponse {
  turn: AssistantTurn;
  usage: Usage;
}

/** A provider that can call tools, one model turn per step. */
export interface ToolCallingProvider extends ModelProvider {
  step(request: StepRequest): Promise<StepResponse>;
}
