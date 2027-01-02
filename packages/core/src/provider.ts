import type { Vendor } from "./events.js";
import type { SpendLine } from "./pricing.js";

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
  /** All input, cached and cache-written tokens included. */
  inputTokens: number;
  outputTokens: number;
  /** Input tokens read from the vendor's cache, billed at a lower price. */
  cachedInputTokens?: number;
  /** Input tokens written to the vendor's cache. */
  cacheWriteTokens?: number;
  /** The count covers a CLI's whole run of requests, not one request. */
  manyRequests?: boolean;
  /** Totals only: each role and model's share, with its price. */
  spend?: SpendLine[];
}

export interface Completion {
  text: string;
  usage: Usage;
}

/** One vendor's model behind the smallest interface the core needs. Adapters live outside core. */
export interface ModelProvider {
  readonly vendor: Vendor;
  readonly model: string;
  /** Signed in to the person's plan, so its tokens aren't billed one by one. */
  readonly plan?: boolean;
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

export interface CodeRequest {
  /** The task's own folder. The agent reads and edits files only inside it. */
  cwd: string;
  system: string;
  /** What to do, in full: the ask and, on a send-back, what to fix. */
  prompt: string;
  /** Crosswise tools the agent may call, such as running allowed commands. */
  tools: readonly ToolDefinition[];
  /** Runs one of `tools`; the caller checks and decides each call. */
  callTool: NonNullable<StepRequest["callTool"]>;
  /** Most model turns before the agent stops. */
  maxTurns: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface CodeResult {
  /** The agent's closing summary of what it did. */
  text: string;
  usage: Usage;
  /** Tool uses the agent's own sandbox refused, such as writing outside the folder. */
  refused: string[];
}

/** An agent that edits code in a folder with its own file tools, such as a coding CLI. */
export interface CodingAgent {
  readonly vendor: ModelProvider["vendor"];
  readonly model: string;
  /** Signed in to the person's plan, so its tokens aren't billed one by one. */
  readonly plan?: boolean;
  /** True when the agent can read and search files itself; otherwise it needs tools for that. */
  readonly readsFiles: boolean;
  code(request: CodeRequest): Promise<CodeResult>;
}
