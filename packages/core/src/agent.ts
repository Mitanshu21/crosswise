import type { TokenBudget } from "./budget.js";
import type { EventBus, AgentEventPayload as EventPayload } from "./events.js";
import { charge } from "./pricing.js";
import type {
  ToolCall,
  ToolCallingProvider,
  ToolDefinition,
  ToolResult,
  TurnMessage,
  Usage,
} from "./provider.js";

export interface Tool extends ToolDefinition {
  /** Read-only tools run without asking. Anything else waits for the person's approval. */
  readOnly: boolean;
  /**
   * Returns why the input is wrong, or undefined when it's fine. Runs before any approval, so
   * the person is never asked to approve a call that can't run.
   */
  check?(input: unknown): string | undefined | Promise<string | undefined>;
  run(input: unknown, context: ToolContext): Promise<string>;
}

export interface ToolContext {
  signal?: AbortSignal;
  /** The task the call belongs to. */
  taskId?: string;
}

export interface ApprovalRequest {
  approvalId: string;
  call: ToolCall;
  tool: Tool;
  /** What the agent had seen before proposing this, so a reviewer can judge it in context. */
  evidence: readonly AgentEvidence[];
  /** Aborts when the run stops; an approver can use it to take down its prompt. */
  signal?: AbortSignal;
}

export interface RunAgentOptions {
  provider: ToolCallingProvider;
  taskId: string;
  agentId: string;
  system: string;
  ask: string;
  tools: readonly Tool[];
  /**
   * Resolves `true` to run a write tool; anything else declines it. Absent means every write is
   * declined. If it throws or rejects, the run fails.
   */
  approve?: (request: ApprovalRequest) => Promise<boolean>;
  bus?: EventBus;
  budget?: TokenBudget;
  signal?: AbortSignal;
  maxSteps?: number;
  maxTokens?: number;
  now?: () => number;
  newId?: () => string;
}

export interface AgentEvidence {
  tool: string;
  input: unknown;
  output: string;
  isError: boolean;
}

export interface AgentRun {
  text: string;
  steps: number;
  usage: Usage;
  /** Every tool call and its output, for the cross-check reviewer. */
  evidence: AgentEvidence[];
  messages: TurnMessage[];
}

export class MaxStepsError extends Error {
  override readonly name = "MaxStepsError";
  constructor(readonly maxSteps: number) {
    super(`Agent stopped after ${maxSteps} steps without finishing`);
  }
}

export const DECLINED = "The person declined this action. Do not retry it; say what was not done.";

/**
 * The tool-calling loop. Each step asks the model for a turn; read-only tools run at once and in
 * parallel, write tools wait for approval. Stops when a turn has no tool calls.
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentRun> {
  const { provider, taskId, agentId, system, ask, tools, approve, bus, budget, signal } = options;
  const {
    maxSteps = 25,
    maxTokens = 16000,
    now = Date.now,
    newId = () => crypto.randomUUID(),
  } = options;
  for (const [name, value] of [
    ["maxSteps", maxSteps],
    ["maxTokens", maxTokens],
  ] as const) {
    if (!Number.isInteger(value) || value < 1) {
      throw new RangeError(`${name} must be a positive integer`);
    }
  }
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  if (byName.size !== tools.length) throw new Error("Tool names must be unique");

  const emit = (event: EventPayload) =>
    bus?.publish({
      ...event,
      taskId,
      agentId,
      vendor: provider.vendor,
      model: provider.model,
      at: now(),
    });

  const messages: TurnMessage[] = [{ role: "user", content: ask }];
  const evidence: AgentEvidence[] = [];
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const definitions = tools.map(({ name, description, inputSchema, readOnly }) => ({
    name,
    description,
    inputSchema,
    readOnly,
  }));
  // Calls a provider makes in its own loop: each counts as a step toward `maxSteps`. As with
  // returned calls, a write waits for every call before it and runs alone; reads wait for writes.
  let step = 0;
  const inFlight = new Set<Promise<unknown>>();
  let writeDone: Promise<unknown> = Promise.resolve();
  const callTool = async (
    { name, input }: { name: string; input: unknown },
    callSignal?: AbortSignal,
  ): Promise<ToolResult> => {
    const call = { id: newId(), name, input };
    if (++step > maxSteps) {
      const refused = {
        callId: call.id,
        content: `Step limit of ${maxSteps} reached. Finish now.`,
        isError: true,
      };
      evidence.push(toEvidence(call, refused));
      return refused;
    }
    const tool = byName.get(name);
    const write = tool !== undefined && !tool.readOnly;
    // Registered at once, so a call that comes next sees this one as under way.
    const waitFor = write ? [writeDone, ...inFlight] : [writeDone];
    let started = false;
    const onStart = () => {
      started = true;
    };
    const running = Promise.allSettled(waitFor)
      .then(() => runCall(call, tool, [...evidence], callSignal, onStart))
      .then(
        (result) => {
          evidence.push(toEvidence(call, result));
          return result;
        },
        (error) => {
          // Given up on, so the agent has no result; the reviewer still sees what became of it.
          const why = error instanceof Error ? error.message : String(error);
          const content = started
            ? `Stopped before it finished, so it may have partly run: ${why}`
            : `Never ran: ${why}`;
          evidence.push(toEvidence(call, { callId: call.id, content, isError: true }));
          throw error;
        },
      );
    inFlight.add(running);
    if (write) writeDone = running;
    try {
      return await running;
    } finally {
      inFlight.delete(running);
    }
  };

  emit({ type: "agent.started", role: "doer" });
  try {
    while (++step <= maxSteps) {
      signal?.throwIfAborted();
      budget?.assertAvailable();
      emit({ type: "agent.state", state: "thinking", label: "Thinking" });
      const { turn, usage: stepUsage } = await provider.step({
        system,
        messages,
        tools: definitions,
        maxTokens: budget ? Math.min(maxTokens, budget.remaining) : maxTokens,
        ...(signal ? { signal } : {}),
        callTool,
      });
      budget?.charge(stepUsage);
      charge(usage, "doer", provider, stepUsage);
      emit({
        type: "usage",
        inputTokens: stepUsage.inputTokens,
        outputTokens: stepUsage.outputTokens,
      });
      messages.push(turn);

      if (turn.toolCalls.length === 0) {
        emit({ type: "agent.state", state: "done", label: "Finished" });
        return { text: turn.text, steps: Math.min(step, maxSteps), usage, evidence, messages };
      }

      const results = await runCalls(turn.toolCalls);
      turn.toolCalls.forEach((call, i) => {
        evidence.push(toEvidence(call, results[i] as ToolResult));
      });
      messages.push({ role: "tool", results });
    }
    throw new MaxStepsError(maxSteps);
  } catch (error) {
    emit({
      type: "agent.state",
      state: "error",
      label: error instanceof Error ? error.name : "Error",
    });
    throw error;
  }

  /** Reads run in parallel; a write waits for earlier calls to finish and runs on its own. */
  async function runCalls(calls: readonly ToolCall[]): Promise<ToolResult[]> {
    const pending: Promise<ToolResult>[] = [];
    for (const call of calls) {
      const tool = byName.get(call.name);
      if (tool && !tool.readOnly) {
        const earlier = await Promise.all(pending);
        const seen = [
          ...evidence,
          ...earlier.map((result, k) => toEvidence(calls[k] as ToolCall, result)),
        ];
        pending.push(Promise.resolve(await runCall(call, tool, seen)));
      } else {
        pending.push(runCall(call, tool, evidence));
      }
    }
    return Promise.all(pending);
  }

  async function runCall(
    call: ToolCall,
    tool: Tool | undefined,
    seen: readonly AgentEvidence[],
    callSignal?: AbortSignal,
    /** Called once the tool itself is about to run. */
    onStart?: () => void,
  ): Promise<ToolResult> {
    // A bridged call also ends when its provider gives up on it, also before it starts.
    const signal =
      callSignal && options.signal
        ? AbortSignal.any([options.signal, callSignal])
        : (callSignal ?? options.signal);
    signal?.throwIfAborted();
    const finish = (content: string, isError: boolean): ToolResult => ({
      callId: call.id,
      content,
      isError,
    });
    if (!tool) return finish(`Unknown tool: ${call.name}`, true);
    let problem: string | undefined;
    try {
      problem = await tool.check?.(call.input);
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    signal?.throwIfAborted();
    if (problem !== undefined) return finish(`Invalid input for ${tool.name}: ${problem}`, true);

    if (!tool.readOnly) {
      const approvalId = newId();
      emit({ type: "approval.requested", approvalId });
      emit({ type: "agent.state", state: "waiting", label: `Waiting for approval: ${tool.name}` });
      let approved = false;
      try {
        let answer: unknown = false;
        if (approve) {
          const request = { approvalId, call, tool, evidence: seen, ...(signal ? { signal } : {}) };
          answer = await untilAborted(approve(request), signal);
        }
        signal?.throwIfAborted();
        approved = answer === true;
      } finally {
        // Also on abort or an approver error, so the UI never keeps a stale prompt.
        emit({ type: "approval.resolved", approvalId, approved });
      }
      if (!approved) return finish(DECLINED, true);
    }

    onStart?.();
    emit({ type: "tool.called", tool: tool.name, readOnly: tool.readOnly });
    emit({ type: "agent.state", state: "tool", label: tool.name });
    try {
      return finish(await tool.run(call.input, { taskId, ...(signal ? { signal } : {}) }), false);
    } catch (error) {
      signal?.throwIfAborted();
      return finish(error instanceof Error ? error.message : String(error), true);
    }
  }
}

/** Settles like `promise`, or rejects with the abort reason as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function toEvidence(call: ToolCall, result: ToolResult): AgentEvidence {
  return { tool: call.name, input: call.input, output: result.content, isError: result.isError };
}
