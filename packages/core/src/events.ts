/** The two model vendors Crosswise runs. */
export type Vendor = "anthropic" | "openai";

/** A doer does the task; a reviewer from the other vendor checks it. */
export type AgentRole = "doer" | "reviewer";

export type AgentState = "thinking" | "tool" | "waiting" | "done" | "error";

export type VerdictKind = "pass" | "revise" | "fail";

interface EventBase {
  taskId: string;
  agentId: string;
  vendor: Vendor;
  model: string;
  /** Milliseconds since the Unix epoch. */
  at: number;
}

/** Every state change an agent makes. The task board and the 3D view both draw from these. */
export type AgentEvent =
  | (EventBase & { type: "agent.started"; role: AgentRole })
  | (EventBase & { type: "agent.state"; state: AgentState; label: string })
  | (EventBase & { type: "tool.called"; tool: string; readOnly: boolean })
  | (EventBase & { type: "review.verdict"; verdict: VerdictKind; issueCount: number })
  | (EventBase & { type: "approval.requested"; approvalId: string })
  | (EventBase & { type: "approval.resolved"; approvalId: string; approved: boolean })
  | (EventBase & { type: "usage"; inputTokens: number; outputTokens: number });

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** An event without the fields that say who sent it and when; senders add those. */
export type AgentEventPayload = DistributiveOmit<
  AgentEvent,
  "taskId" | "agentId" | "vendor" | "model" | "at"
>;

/** An event with the bus's sequence id, so a client can resume after a reconnect. */
export interface Envelope {
  readonly id: number;
  readonly event: Readonly<AgentEvent>;
}

export type Listener = (envelope: Envelope) => void;

interface Subscription {
  readonly listener: Listener;
  active: boolean;
}

export interface EventBusOptions {
  /** How many recent events are kept for replay. */
  capacity?: number;
  /**
   * Called when a listener throws; the other listeners still run. Defaults to console.error.
   * If this handler throws too, its error is rethrown in a microtask, which in Node ends the
   * process unless an `uncaughtException` handler is installed.
   */
  onListenerError?: (error: unknown) => void;
}

/**
 * In-process fan-out with a fixed-size ring buffer for replay.
 * Publishing is O(listeners); replay is O(events returned). Events are delivered in id order,
 * also when a listener publishes from inside a listener. Events are stored by reference:
 * don't change an event after publishing it.
 */
export class EventBus {
  readonly #ring: (Envelope | undefined)[];
  readonly #subscriptions = new Set<Subscription>();
  readonly #onListenerError: (error: unknown) => void;
  readonly #pending: Envelope[] = [];
  #snapshot: Subscription[] | undefined;
  #draining = false;
  #nextId = 1;

  constructor({ capacity = 1024, onListenerError = logListenerError }: EventBusOptions = {}) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError("capacity must be a positive integer");
    }
    this.#ring = new Array(capacity);
    this.#onListenerError = onListenerError;
  }

  /** Id of the newest event, or 0 before the first one. */
  get lastId(): number {
    return this.#nextId - 1;
  }

  publish(event: AgentEvent): Envelope {
    const envelope: Envelope = { id: this.#nextId++, event };
    this.#ring[envelope.id % this.#ring.length] = envelope;
    this.#pending.push(envelope);
    if (!this.#draining) this.#drain();
    return envelope;
  }

  /**
   * Events newer than `afterId`, oldest first.
   * An id this bus never issued (not a whole number, or newer than `lastId`, as after a server
   * restart) replays everything still buffered. Events that fell out of the buffer are skipped;
   * compare the first id returned with `afterId + 1` to detect that gap.
   */
  since(afterId: number): Envelope[] {
    const from = Number.isInteger(afterId) && afterId <= this.lastId ? afterId + 1 : 1;
    const oldest = Math.max(1, this.#nextId - this.#ring.length);
    const out: Envelope[] = [];
    for (let id = Math.max(from, oldest); id < this.#nextId; id++) {
      const envelope = this.#ring[id % this.#ring.length];
      if (envelope) out.push(envelope);
    }
    return out;
  }

  /**
   * Each call is its own subscription, also for the same function. A subscription added during a
   * publish starts with the next event; one removed during a publish gets no further calls.
   * To resume a client, subscribe first and then replay with `since`, skipping live ids already
   * replayed.
   */
  subscribe(listener: Listener): () => void {
    const subscription: Subscription = { listener, active: true };
    this.#subscriptions.add(subscription);
    this.#snapshot = undefined;
    return () => {
      if (!subscription.active) return;
      subscription.active = false;
      this.#subscriptions.delete(subscription);
      this.#snapshot = undefined;
    };
  }

  #report(error: unknown): void {
    try {
      this.#onListenerError(error);
    } catch (handlerError) {
      // A failing error handler must not stop delivery; surface it outside the drain.
      queueMicrotask(() => {
        throw handlerError;
      });
    }
  }

  #drain(): void {
    this.#draining = true;
    try {
      for (let i = 0; i < this.#pending.length; i++) {
        const envelope = this.#pending[i] as Envelope;
        this.#snapshot ??= [...this.#subscriptions];
        for (const subscription of this.#snapshot) {
          if (!subscription.active) continue;
          try {
            subscription.listener(envelope);
          } catch (error) {
            this.#report(error);
          }
        }
      }
    } finally {
      this.#pending.length = 0;
      this.#draining = false;
    }
  }
}

function logListenerError(error: unknown): void {
  console.error("[crosswise] event listener failed:", error);
}
