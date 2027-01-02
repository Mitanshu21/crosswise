// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SpendLine } from "../types";
import { modelName, spendSummary, TaskSpend } from "./Spend";

afterEach(cleanup);

const line = (over: Partial<SpendLine>): SpendLine => ({
  role: "doer",
  model: "claude-opus-5-6",
  plan: false,
  inputTokens: 10_000,
  cachedInputTokens: 0,
  outputTokens: 2_000,
  usd: 0.08,
  ...over,
});

describe("modelName", () => {
  it("writes model ids the way their makers do", () => {
    expect(modelName("claude-opus-5-6")).toBe("Claude Opus 5.6");
    expect(modelName("claude-haiku-5-5")).toBe("Claude Haiku 5.5");
    expect(modelName("gpt-6.3-astra")).toBe("GPT-6.3 Astra");
    expect(modelName("custom")).toBe("Custom");
  });
});

describe("spendSummary", () => {
  it("adds up what's billed per token and leaves out what ran on a plan", () => {
    const spend = [
      line({ usd: 0.3 }),
      line({ role: "reviewer", model: "gpt-6.3-astra", usd: 0.12 }),
    ];
    expect(spendSummary({ inputTokens: 20_000, outputTokens: 4_000, spend })).toBe(
      "24k tokens, about $0.42",
    );
    const planned = [line({ plan: true, usd: 5 }), line({ role: "reviewer", usd: 0.004 })];
    expect(spendSummary({ inputTokens: 20_000, outputTokens: 4_000, spend: planned })).toBe(
      "24k tokens, under $0.01",
    );
    expect(
      spendSummary({ inputTokens: 1_500_000, outputTokens: 0, spend: [line({ plan: true })] }),
    ).toBe("1.5M tokens, on your plan");
  });

  it("gives tokens only when a billed model's price isn't known, or for an older task", () => {
    const spend = [line({ usd: 0.3 }), line({ role: "reviewer", model: "new-model", usd: null })];
    expect(spendSummary({ inputTokens: 20_000, outputTokens: 4_000, spend })).toBe("24k tokens");
    expect(spendSummary({ inputTokens: 900, outputTokens: 0 })).toBe("900 tokens");
  });
});

describe("TaskSpend", () => {
  it("shows doing and review apart, with what each model cost and the plan note", () => {
    render(
      <TaskSpend
        usage={{
          inputTokens: 130_000,
          outputTokens: 14_000,
          spend: [
            line({
              plan: true,
              inputTokens: 120_000,
              cachedInputTokens: 90_000,
              outputTokens: 12_000,
              usd: 0.5,
            }),
            line({ role: "reviewer", model: "gpt-6.3-astra", inputTokens: 10_000, usd: 0.16 }),
          ],
        }}
      />,
    );
    expect(screen.getByText("144k tokens, about $0.16 used")).toBeTruthy();
    const [doing, review] = screen.getAllByRole("listitem").map((item) => item.textContent);
    expect(doing).toBe(
      "Doing: Claude Opus 5.6, 132k tokens (90k read from cache), on your plan (about $0.50 at API prices)",
    );
    expect(review).toBe("Review: GPT-6.3 Astra, 12k tokens, about $0.16");
    expect(screen.getByText(/use your plan's limits instead/)).toBeTruthy();
  });

  it("says so for a model with no known price, and shows nothing before any tokens", () => {
    const { container, rerender } = render(
      <TaskSpend usage={{ inputTokens: 0, outputTokens: 0 }} />,
    );
    expect(container.textContent).toBe("");
    rerender(
      <TaskSpend
        usage={{
          inputTokens: 1,
          outputTokens: 1,
          spend: [line({ model: "x", usd: null, inputTokens: 1, outputTokens: 1 })],
        }}
      />,
    );
    expect(screen.getByRole("listitem").textContent).toBe(
      "Doing: X, 2 tokens, no price known for this model",
    );
    expect(screen.queryByText(/plan's limits/)).toBeNull();
  });
});
