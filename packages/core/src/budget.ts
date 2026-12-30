import type { Usage } from "./provider.js";

export class BudgetExceededError extends Error {
  override readonly name = "BudgetExceededError";
  constructor(
    readonly limit: number,
    readonly used: number,
  ) {
    super(`Token budget used up: ${used} of ${limit} tokens`);
  }
}

/**
 * Tokens a task may spend across every model call, input and output together.
 * A soft cap: callers clamp a call's output to `remaining`, but the input tokens of the last call
 * can still take the total past the limit.
 */
export class TokenBudget {
  #used = 0;

  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError("limit must be a positive integer");
    }
  }

  get used(): number {
    return this.#used;
  }

  get remaining(): number {
    return Math.max(0, this.limit - this.#used);
  }

  /** Throws before a call once nothing is left, so a task stops and asks instead of overspending. */
  assertAvailable(): void {
    if (this.#used >= this.limit) throw new BudgetExceededError(this.limit, this.#used);
  }

  charge({ inputTokens, outputTokens }: Usage): void {
    this.#used += inputTokens + outputTokens;
  }
}
