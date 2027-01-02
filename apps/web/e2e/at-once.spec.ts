import { expect, type Page, test } from "@playwright/test";

type Call = { method: string; path: string; body?: Record<string, unknown> };
const calls = async (page: Page): Promise<Call[]> =>
  (await page.request.get("/__calls")).json() as Promise<Call[]>;
const shop = "/home/mit/shop";

test.beforeEach(async ({ page }) => {
  await page.request.post("/__reset");
  page.on("pageerror", (error) => {
    throw error;
  });
});

test("Settings sets how many coding tasks run at once", async ({ page }) => {
  await page.goto("/#/settings");
  const group = page.getByRole("radiogroup", { name: "Tasks at once" });
  await expect(group.getByRole("radio", { name: "3" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByText("How many coding tasks run at the same time")).toBeVisible();
  await group.getByRole("radio", { name: "2" }).click();
  await expect(group.getByRole("radio", { name: "2" })).toHaveAttribute("aria-checked", "true");
  const sent = (await calls(page)).filter((c) => c.path === "/api/queue/at-once");
  expect(sent.map((c) => [c.method, c.body])).toEqual([["PUT", { count: 2 }]]);
});

test("a task waiting for a free place says why", async ({ page }) => {
  await page.goto(`/#/p/${encodeURIComponent(shop)}/tasks`);
  await page.request.post("/__queue", {
    data: {
      id: "x1",
      ask: "Rename the checkout button",
      note: SLOTS,
    },
  });
  const reason = page.getByText(SLOTS);
  await expect(reason).toBeVisible();
  // The whole reason shows in the list, on a phone too, not cut off mid-sentence.
  const cut = await reason.evaluate(
    (el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1,
  );
  expect(cut).toBe(false);
  // Opened, it offers the one setting that lets more run together.
  await page.getByText("Rename the checkout button").click();
  await page.getByRole("button", { name: "Run more at once" }).click();
  await expect(page.getByRole("radiogroup", { name: "Tasks at once" })).toBeVisible();
});

const SLOTS = "Waiting: 3 tasks are running, in shop and blog. It starts when one finishes.";

test("a queue stopped at its spend limit shows under Needs you, and Resume starts it", async ({
  page,
}) => {
  await page.goto("/");
  const needs = page.getByRole("region", { name: "Needs you" });
  const before = await needs.getByRole("heading").textContent();
  await page.request.post("/__queue", {
    data: { id: "p1", ask: "Rename the checkout button", note: PAUSED },
  });
  await page.request.post("/__paused", {
    data: { pauseNote: "The queue spent its limit of 30,000,000 tokens." },
  });
  const row = needs.getByRole("status");
  await expect(row).toHaveText(
    /^PausedThe queue spent its limit of 30,000,000 tokens\. 1 task waits to start\. Resume goes on with a fresh count\.Resume$/,
  );
  // It counts as one more thing that needs you.
  const count = (text: string | null) => Number(/· (\d+)/.exec(text ?? "")?.[1] ?? 0);
  await expect(needs.getByRole("heading")).toHaveText(new RegExp(`· ${count(before) + 1}$`));
  await row.getByRole("button", { name: "Resume" }).click();
  await expect(row).toHaveCount(0);
  const sent = (await calls(page)).filter((c) => c.path === "/api/queue/resume");
  expect(sent.map((c) => c.method)).toEqual(["POST"]);
});

const PAUSED =
  "Waiting: the queue spent its limit of 30,000,000 tokens. Press Resume to go on with a fresh count.";
