import { expect, test } from "@playwright/test";

const shop = "/home/mit/shop";
const tasks = `/#/p/${encodeURIComponent(shop)}/tasks`;

test.beforeEach(async ({ page }) => {
  await page.request.post("/__reset");
  page.on("pageerror", (error) => {
    throw error;
  });
});

test("a task shows its tokens and cost, doing and review apart", async ({ page }, info) => {
  await page.request.post("/__queue", {
    data: {
      id: "c1",
      ask: "Add a size chart",
      status: "ready",
      usage: {
        inputTokens: 130_000,
        outputTokens: 14_000,
        spend: [
          {
            role: "doer",
            model: "claude-opus-5-6",
            plan: true,
            inputTokens: 120_000,
            cachedInputTokens: 90_000,
            outputTokens: 12_000,
            usd: 0.5,
          },
          {
            role: "reviewer",
            model: "gpt-6.3-astra",
            plan: false,
            inputTokens: 10_000,
            cachedInputTokens: 0,
            outputTokens: 2_000,
            usd: 0.16,
          },
        ],
      },
    },
  });
  await page.goto(`${tasks}/c1`);
  const summary = page.getByText("144k tokens, about $0.16 used");
  await expect(summary).toBeVisible();
  // The lines stay folded until asked for.
  const doing = page.getByText(/^Doing: Claude Opus 5\.6, 132k tokens/);
  await expect(doing).toBeHidden();
  await summary.click();
  await expect(doing).toHaveText(
    "Doing: Claude Opus 5.6, 132k tokens (90k read from cache), on your plan (about $0.50 at API prices)",
  );
  await expect(page.getByText("Review: GPT-6.3 Astra, 12k tokens, about $0.16")).toBeVisible();
  await expect(page.getByText(/so they use your plan's limits instead/)).toBeVisible();
  // Nothing spills past the screen, on a phone too.
  const wide = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
  expect(wide).toBe(false);
  await page.screenshot({ path: `test-results/screens/${info.project.name}-task-cost.png` });
});

test("a chat's answer shows what it cost too", async ({ page }) => {
  await page.request.post("/__work", {
    data: {
      task: {
        id: "t1",
        status: "done",
        result: "You have 2 open PRs.",
        verdicts: [{ verdict: "pass", issues: [], confidence: 0.9 }],
        usage: {
          inputTokens: 2_000,
          outputTokens: 400,
          spend: [
            {
              role: "doer",
              model: "claude-opus-5-6",
              plan: false,
              inputTokens: 1_500,
              cachedInputTokens: 0,
              outputTokens: 300,
              usd: 0.012,
            },
            {
              role: "reviewer",
              model: "gpt-6.3-astra",
              plan: false,
              inputTokens: 500,
              cachedInputTokens: 0,
              outputTokens: 100,
              usd: 0.008,
            },
          ],
        },
      },
    },
  });
  await page.goto("/#/chats/t1");
  await page.getByText("2k tokens, about $0.02 used").click();
  await expect(page.getByText("Doing: Claude Opus 5.6, 2k tokens, about $0.01")).toBeVisible();
  await expect(page.getByText("Review: GPT-6.3 Astra, 600 tokens, under $0.01")).toBeVisible();
  // No plan was used, so there's no note about one.
  await expect(page.getByText(/plan's limits/)).toHaveCount(0);
});
