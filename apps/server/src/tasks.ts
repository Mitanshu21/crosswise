import {
  type AgentEvidence,
  type ApprovalRequest,
  BudgetExceededError,
  crossCheck,
  type EventBus,
  reviewOnce,
  runAgent,
  TokenBudget,
  type Tool,
  type ToolCallingProvider,
  type Usage,
  type Vendor,
  type Verdict,
} from "@crosswise/core";

export type TaskStatus = "working" | "needs_you" | "done" | "disputed" | "failed" | "cancelled";

export interface TaskView {
  id: string;
  ask: string;
  status: TaskStatus;
  doer: Vendor;
  reviewer: Vendor;
  /** The answer that passed review, or the doer's last version when disputed. */
  result?: string;
  /** The doer's first version, when the reviewer still disagrees after the revision. */
  original?: string;
  verdicts: Verdict[];
  error?: string;
  usage: Usage;
  createdAt: number;
  updatedAt: number;
}

export interface ApprovalView {
  id: string;
  taskId: string;
  tool: string;
  input: unknown;
  /** The other vendor's review of the proposed action; null when the review could not run. */
  verdict: Verdict | null;
  reviewError?: string;
  createdAt: number;
}

export interface TaskServiceOptions {
  bus: EventBus;
  providers: Record<Vendor, ToolCallingProvider>;
  tools?: readonly Tool[];
  system?: string;
  /** Tokens one task may spend across all calls. */
  budgetTokens?: number;
  now?: () => number;
  newId?: () => string;
  /** Called with a fresh copy whenever a task or the list of waiting approvals changes. */
  onChange?: (change: TaskChange) => void;
  /** Finished tasks beyond this many are forgotten, oldest first. */
  maxTasks?: number;
}

export type TaskChange =
  { kind: "task"; task: TaskView } | { kind: "approvals"; approvals: ApprovalView[] };

const DEFAULT_SYSTEM = `You are Crosswise, a careful assistant working for one person.
Answer what they asked, using tools when they help. Say plainly what you could not check.
Any action that sends, changes or deletes something waits for their approval.`;

/** Evidence is capped per item so a large tool output cannot blow up the review. */
const EVIDENCE_LIMIT = 4000;

interface TaskState {
  view: TaskView;
  controller: AbortController;
  done: Promise<void>;
}

interface PendingApproval {
  view: ApprovalView;
  resolve: (approved: boolean) => void;
}

/**
 * Runs each task: the doer works with tools, writes go through a review by the other vendor and
 * then the person's approval, and the final answer is cross-checked before it is shown.
 */
export class TaskService {
  readonly #tasks = new Map<string, TaskState>();
  readonly #approvals = new Map<string, PendingApproval>();
  readonly #options: Required<Omit<TaskServiceOptions, "tools" | "onChange">> & {
    tools: readonly Tool[];
    onChange: (change: TaskChange) => void;
  };
  #nextDoer: Vendor = "anthropic";

  constructor(options: TaskServiceOptions) {
    this.#options = {
      tools: [],
      system: DEFAULT_SYSTEM,
      budgetTokens: 200_000,
      now: Date.now,
      newId: () => crypto.randomUUID(),
      onChange: () => {},
      maxTasks: 1000,
      ...options,
    };
  }

  create(ask: string, doer?: Vendor): TaskView {
    const text = ask.trim();
    if (!text) throw new Error("The ask is empty");
    const vendor = doer ?? this.#takeNextDoer();
    const at = this.#options.now();
    const view: TaskView = {
      id: this.#options.newId(),
      ask: text,
      status: "working",
      doer: vendor,
      reviewer: vendor === "anthropic" ? "openai" : "anthropic",
      verdicts: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: at,
      updatedAt: at,
    };
    const controller = new AbortController();
    const state: TaskState = { view, controller, done: Promise.resolve() };
    this.#tasks.set(view.id, state);
    this.#evict();
    state.done = this.#run(state);
    this.#notifyTask(view);
    return snapshot(view);
  }

  list(): TaskView[] {
    return [...this.#tasks.values()].map(({ view }) => snapshot(view)).reverse();
  }

  get(id: string): TaskView | undefined {
    const state = this.#tasks.get(id);
    return state && snapshot(state.view);
  }

  approvals(): ApprovalView[] {
    return [...this.#approvals.values()].map(({ view }) => ({ ...view }));
  }

  /** Returns false when no such approval is waiting. */
  answer(approvalId: string, approved: boolean): boolean {
    const pending = this.#approvals.get(approvalId);
    if (!pending) return false;
    this.#approvals.delete(approvalId);
    pending.resolve(approved);
    this.#notifyApprovals();
    return true;
  }

  /** Returns false when the task is unknown or already finished. */
  cancel(id: string): boolean {
    const state = this.#tasks.get(id);
    if (!state || !isRunning(state.view.status)) return false;
    state.controller.abort(new Error("Cancelled by the person"));
    return true;
  }

  /** Resolves when every task started so far has finished. */
  async idle(): Promise<void> {
    await Promise.all([...this.#tasks.values()].map(({ done }) => done));
  }

  #takeNextDoer(): Vendor {
    const vendor = this.#nextDoer;
    this.#nextDoer = vendor === "anthropic" ? "openai" : "anthropic";
    return vendor;
  }

  #update(state: TaskState, patch: Partial<TaskView>): void {
    Object.assign(state.view, patch, { updatedAt: this.#options.now() });
    this.#notifyTask(state.view);
  }

  #notifyTask(view: TaskView): void {
    this.#notify({ kind: "task", task: snapshot(view) });
  }

  #notifyApprovals(): void {
    this.#notify({ kind: "approvals", approvals: this.approvals() });
  }

  /** A failing listener must never stop a task. */
  #notify(change: TaskChange): void {
    try {
      this.#options.onChange(change);
    } catch (error) {
      console.error("[crosswise] change listener failed:", error);
    }
  }

  #evict(): void {
    const excess = this.#tasks.size - this.#options.maxTasks;
    if (excess <= 0) return;
    let removed = 0;
    for (const [id, { view }] of this.#tasks) {
      if (removed >= excess) break;
      if (isRunning(view.status)) continue;
      this.#tasks.delete(id);
      removed++;
    }
  }

  async #run(state: TaskState): Promise<void> {
    const { bus, providers, tools, system, budgetTokens } = this.#options;
    const { view, controller } = state;
    const doer = providers[view.doer];
    const reviewer = providers[view.reviewer];
    const budget = new TokenBudget(budgetTokens);
    const signal = controller.signal;
    const agentIds = { doer: `${view.id}:doer`, reviewer: `${view.id}:reviewer` };
    try {
      const run = await runAgent({
        provider: doer,
        taskId: view.id,
        agentId: agentIds.doer,
        system,
        ask: view.ask,
        tools,
        bus,
        budget,
        signal,
        approve: (request) => this.#approve(state, request, budget, reviewer),
      });
      addUsage(view.usage, run.usage);
      const outcome = await crossCheck({
        doer,
        reviewer,
        input: {
          taskId: view.id,
          ask: view.ask,
          result: run.text,
          evidence: run.evidence.map(formatEvidence),
        },
        agentIds,
        bus,
        budget,
        signal,
      });
      this.#update(state, {
        status: outcome.status === "passed" ? "done" : "disputed",
        result: outcome.result,
        ...(outcome.status === "disputed" ? { original: outcome.original } : {}),
        verdicts: outcome.verdicts,
      });
      addUsage(view.usage, outcome.usage);
    } catch (error) {
      this.#update(state, {
        status: signal.aborted ? "cancelled" : "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      let removed = false;
      for (const [id, pending] of this.#approvals) {
        if (pending.view.taskId !== view.id) continue;
        this.#approvals.delete(id);
        removed = true;
      }
      if (removed) this.#notifyApprovals();
    }
  }

  /** The other vendor reviews the proposed action first; the person then sees both. */
  async #approve(
    state: TaskState,
    { approvalId, call, tool, signal }: ApprovalRequest,
    budget: TokenBudget,
    reviewer: ToolCallingProvider,
  ): Promise<boolean> {
    const { view } = state;
    let verdict: Verdict | null = null;
    let reviewError: string | undefined;
    try {
      const review = await reviewOnce({
        doerVendor: view.doer,
        reviewer,
        input: {
          taskId: view.id,
          ask: view.ask,
          result: `Proposed action: ${tool.name}\nInput: ${JSON.stringify(call.input)}`,
          evidence: [],
        },
        agentIds: { reviewer: `${view.id}:reviewer` },
        bus: this.#options.bus,
        budget,
        ...(signal ? { signal } : {}),
      });
      verdict = review.verdict;
      addUsage(view.usage, review.usage);
    } catch (error) {
      // The person still decides; they see that the second opinion is missing.
      if (signal?.aborted || error instanceof BudgetExceededError) throw error;
      reviewError = error instanceof Error ? error.message : String(error);
    }
    // A reviewer that ignored the abort must not bring a cancelled task back.
    signal?.throwIfAborted();
    if (!isRunning(view.status)) throw new Error("Task is no longer running");
    this.#update(state, { status: "needs_you" });
    try {
      return await new Promise<boolean>((resolve) => {
        this.#approvals.set(approvalId, {
          view: {
            id: approvalId,
            taskId: view.id,
            tool: tool.name,
            input: call.input,
            verdict,
            ...(reviewError ? { reviewError } : {}),
            createdAt: this.#options.now(),
          },
          resolve,
        });
        this.#notifyApprovals();
      });
    } finally {
      if (state.view.status === "needs_you") this.#update(state, { status: "working" });
    }
  }
}

function isRunning(status: TaskStatus): boolean {
  return status === "working" || status === "needs_you";
}

/** A copy that callers can't use to change the task. */
function snapshot(view: TaskView): TaskView {
  return { ...view, usage: { ...view.usage }, verdicts: [...view.verdicts] };
}

function addUsage(total: Usage, more: Usage): void {
  total.inputTokens += more.inputTokens;
  total.outputTokens += more.outputTokens;
}

function formatEvidence({ tool, input, output, isError }: AgentEvidence): string {
  const head = `${tool} ${JSON.stringify(input)}${isError ? " (error)" : ""}`;
  const body =
    output.length > EVIDENCE_LIMIT ? `${output.slice(0, EVIDENCE_LIMIT)}\n[cut]` : output;
  return `${head}\n${body}`;
}
