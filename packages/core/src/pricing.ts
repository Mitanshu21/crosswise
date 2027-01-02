import type { Usage } from "./provider.js";

/** US dollars for 1M tokens. `cacheWrite` is the shortest retention's price. */
interface Rates {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
}

interface Price extends Rates {
  /** A request with more input tokens than this is billed wholly at `rates`. */
  over?: { inputTokens: number; rates: Rates };
}

/**
 * Published API prices, checked on 2027-01-02 at platform.claude.com/docs/en/about-claude/pricing
 * and developers.openai.com/api/docs/models/gpt-6.3-astra. A model not listed gets no dollar
 * figure rather than a guess.
 */
const OPUS: Price = { input: 4, cachedInput: 0.2, cacheWrite: 5, output: 20 };
export const PRICES: Readonly<Record<string, Price>> = {
  "claude-fable-5-2": { input: 8, cachedInput: 0.2, cacheWrite: 10, output: 40 },
  "claude-opus-5-6": OPUS,
  "claude-opus-5-5": OPUS,
  "claude-sonnet-5-6": { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
  "claude-haiku-5-5": {
    input: 0.1,
    cachedInput: 0.01,
    cacheWrite: 0.125,
    output: 0.5,
    over: {
      inputTokens: 100_000,
      rates: { input: 0.5, cachedInput: 0.05, cacheWrite: 0.625, output: 2.5 },
    },
  },
  "gpt-6.3-astra": {
    input: 8,
    cachedInput: 0.4,
    cacheWrite: 10,
    output: 40,
    over: {
      inputTokens: 272_000,
      rates: { input: 16, cachedInput: 0.8, cacheWrite: 20, output: 60 },
    },
  },
};

export type SpendRole = "doer" | "reviewer";

/** What one model used in one role on a task, and what it costs at API prices. */
export interface SpendLine {
  role: SpendRole;
  model: string;
  /** Run through a CLI signed in to the person's plan, so no per-token bill comes from it. */
  plan: boolean;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** null when no price is known for the model. */
  usd: number | null;
}

/** The dollars one call costs, or null for a model with no known price. */
export function costOf(model: string, usage: Usage): number | null {
  const price = PRICES[model];
  if (!price) return null;
  // A CLI's count covers many requests, so no single one is known to pass the long-context line.
  const rates =
    price.over && !usage.manyRequests && usage.inputTokens > price.over.inputTokens
      ? price.over.rates
      : price;
  const cached = usage.cachedInputTokens ?? 0;
  const written = usage.cacheWriteTokens ?? 0;
  const plain = Math.max(0, usage.inputTokens - cached - written);
  return (
    (plain * rates.input +
      cached * rates.cachedInput +
      written * rates.cacheWrite +
      usage.outputTokens * rates.output) /
    1_000_000
  );
}

/** Adds one call's usage to `total`: its tokens, and a line for this role and model. */
export function charge(
  total: Usage,
  role: SpendRole,
  provider: { model: string; plan?: boolean },
  usage: Usage,
): void {
  addUsage(total, {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    spend: [
      {
        role,
        model: provider.model,
        plan: provider.plan === true,
        inputTokens: usage.inputTokens,
        cachedInputTokens: usage.cachedInputTokens ?? 0,
        outputTokens: usage.outputTokens,
        usd: costOf(provider.model, usage),
      },
    ],
  });
}

/** Adds `more` to `total`, merging spend lines of the same role and model. */
export function addUsage(total: Usage, more: Usage): void {
  total.inputTokens += more.inputTokens;
  total.outputTokens += more.outputTokens;
  if (!more.spend?.length) return;
  const spend = total.spend ?? [];
  total.spend = spend;
  for (const line of more.spend) {
    const same = spend.find(
      (old) => old.role === line.role && old.model === line.model && old.plan === line.plan,
    );
    if (!same) {
      spend.push({ ...line });
      continue;
    }
    same.inputTokens += line.inputTokens;
    same.cachedInputTokens += line.cachedInputTokens;
    same.outputTokens += line.outputTokens;
    same.usd = same.usd === null || line.usd === null ? null : same.usd + line.usd;
  }
}
