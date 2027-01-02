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
  await expect(
    page.getByText("Crosswise sends no telemetry, analytics or crash reports."),
  ).toBeVisible();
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
      note: "Waiting: 3 tasks are already running. It starts when one finishes.",
    },
  });
  await expect(
    page.getByText("Waiting: 3 tasks are already running. It starts when one finishes."),
  ).toBeVisible();
});
