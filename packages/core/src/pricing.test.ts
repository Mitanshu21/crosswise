import { describe, expect, it } from "vitest";
import { addUsage, charge, costOf } from "./pricing.js";
import type { Usage } from "./provider.js";

const M = 1_000_000;

describe("costOf", () => {
  it("prices plain, cached and cache-written input apart, at the published rates", () => {
    // Opus 5.6: $4 in, $0.20 cached, $5 cache write, $20 out for 1M tokens.
    expect(
      costOf("claude-opus-5-6", {
        inputTokens: 3 * M,
        cachedInputTokens: M,
        cacheWriteTokens: M,
        outputTokens: M,
      }),
    ).toBeCloseTo(4 + 0.2 + 5 + 20, 10);
    expect(costOf("gpt-6.3-astra", { inputTokens: 100_000, outputTokens: 10_000 })).toBeCloseTo(
      0.8 + 0.4,
      10,
    );
  });

  it("bills a long request wholly at the long-context rate, but not a CLI's many requests", () => {
    const long: Usage = { inputTokens: 300_000, outputTokens: 0 };
    expect(costOf("gpt-6.3-astra", long)).toBeCloseTo((300_000 * 16) / M, 10);
    expect(costOf("gpt-6.3-astra", { ...long, manyRequests: true })).toBeCloseTo(
      (300_000 * 8) / M,
      10,
    );
    expect(costOf("claude-haiku-5-5", { inputTokens: 100_001, outputTokens: 0 })).toBeCloseTo(
      (100_001 * 0.5) / M,
      10,
    );
    expect(costOf("claude-haiku-5-5", { inputTokens: 100_000, outputTokens: 0 })).toBeCloseTo(
      (100_000 * 0.1) / M,
      10,
    );
  });

  it("gives no figure for a model with no known price", () => {
    expect(costOf("some-new-model", { inputTokens: 1, outputTokens: 1 })).toBeNull();
  });
});

describe("charge and addUsage", () => {
  it("keeps a line per role and model, and an unknown price makes that line's total unknown", () => {
    const total: Usage = { inputTokens: 0, outputTokens: 0 };
    const opus = { model: "claude-opus-5-6" };
    charge(total, "doer", opus, { inputTokens: M, outputTokens: 0 });
    charge(total, "doer", opus, { inputTokens: M, cachedInputTokens: M, outputTokens: 0 });
    charge(
      total,
      "reviewer",
      { model: "gpt-6.3-astra", plan: true },
      { inputTokens: 100_000, outputTokens: 0 },
    );
    charge(total, "reviewer", { model: "x" }, { inputTokens: 1, outputTokens: 0 });
    expect(total.inputTokens).toBe(2 * M + 100_001);
    expect(total.spend).toEqual([
      {
        role: "doer",
        model: "claude-opus-5-6",
        plan: false,
        inputTokens: 2 * M,
        cachedInputTokens: M,
        outputTokens: 0,
        usd: 4.2,
      },
      {
        role: "reviewer",
        model: "gpt-6.3-astra",
        plan: true,
        inputTokens: 100_000,
        cachedInputTokens: 0,
        outputTokens: 0,
        usd: 0.8,
      },
      {
        role: "reviewer",
        model: "x",
        plan: false,
        inputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 0,
        usd: null,
      },
    ]);

    const more: Usage = { inputTokens: 0, outputTokens: 0 };
    charge(more, "reviewer", { model: "x" }, { inputTokens: 1, outputTokens: 0 });
    charge(more, "doer", opus, { inputTokens: M, outputTokens: 0 });
    addUsage(total, more);
    expect(total.spend?.map((line) => line.usd)).toEqual([8.2, 0.8, null]);
    // The line added was copied, so a later change to the first total leaves `more` as it was.
    expect(more.spend?.[1]?.usd).toBe(4);
  });

  it("leaves a total without spend when only plain counts are added", () => {
    const total: Usage = { inputTokens: 1, outputTokens: 1 };
    addUsage(total, { inputTokens: 2, outputTokens: 3 });
    expect(total).toEqual({ inputTokens: 3, outputTokens: 4 });
  });
});
