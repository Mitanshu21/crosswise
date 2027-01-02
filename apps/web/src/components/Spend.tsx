import type { SpendLine, Usage } from "../types";

const ROLE = { doer: "Doing", reviewer: "Review" } as const;
const cap = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** "claude-opus-5-6" as "Claude Opus 5.6", "gpt-6.3-astra" as "GPT-6.3 Astra". */
export function modelName(model: string): string {
  const [first = "", second = "", ...rest] = model.replace(/(\d)-(\d)/g, "$1.$2").split("-");
  if (first === "gpt") return [`GPT-${second}`, ...rest.map(cap)].join(" ");
  return [first, second, ...rest].filter(Boolean).map(cap).join(" ");
}

export const tokenCount = (n: number) =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
    : n >= 1000
      ? `${Math.round(n / 1000)}k`
      : String(n);

const dollars = (usd: number) => (usd < 0.01 ? "under $0.01" : `about $${usd.toFixed(2)}`);

/** What a task cost at API prices, leaving out what ran on a plan; null when it isn't known. */
function billed(lines: SpendLine[]): number | null {
  const paid = lines.filter((line) => !line.plan);
  if (paid.length === 0 || paid.some((line) => line.usd === null)) return null;
  return paid.reduce((sum, line) => sum + (line.usd ?? 0), 0);
}

/** "12k tokens, about $0.42": the short form for a task's header. */
export function spendSummary(usage: Usage): string {
  const all = `${tokenCount(usage.inputTokens + usage.outputTokens)} tokens`;
  const lines = usage.spend ?? [];
  const usd = billed(lines);
  if (usd !== null) return `${all}, ${dollars(usd)}`;
  return lines.length > 0 && lines.every((line) => line.plan) ? `${all}, on your plan` : all;
}

function lineCost(line: SpendLine): string {
  if (line.usd === null) return "no price known for this model";
  return line.plan ? `on your plan (${dollars(line.usd)} at API prices)` : dollars(line.usd);
}

/** What a task used, doing and review apart, with each model's cost. */
export function TaskSpend({ usage }: { usage: Usage }) {
  const lines = usage.spend ?? [];
  if (usage.inputTokens + usage.outputTokens === 0) return null;
  // Tasks from before costs were counted have their tokens only.
  if (lines.length === 0) {
    return <p className="text-xs text-zinc-500 dark:text-zinc-400">{spendSummary(usage)} used</p>;
  }
  return (
    <details className="text-xs text-zinc-500 dark:text-zinc-400">
      <summary className="cursor-pointer select-none">{spendSummary(usage)} used</summary>
      <ul className="mt-2 space-y-1">
        {lines.map((line) => (
          <li key={`${line.role}${line.model}${line.plan}`} className="tabular-nums">
            <span className="font-medium text-zinc-700 dark:text-zinc-300">{ROLE[line.role]}:</span>{" "}
            {modelName(line.model)}, {tokenCount(line.inputTokens + line.outputTokens)} tokens
            {line.cachedInputTokens > 0 &&
              ` (${tokenCount(line.cachedInputTokens)} read from cache)`}
            , {lineCost(line)}
          </li>
        ))}
      </ul>
      <p className="mt-2">
        Dollars use each model's published API price, so they're close to the bill but not the bill
        itself.
        {lines.some((line) => line.plan) &&
          " Claude Code and Codex run on your own sign-in, so they use your plan's limits instead."}
      </p>
    </details>
  );
}
