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

test("Settings shows what task folders take, and removes a stopped task's and a left-over one", async ({
  page,
}) => {
  await page.request.post("/__queue", {
    data: { id: "s1", ask: "Try the new parser", status: "parked", folder: "/w/app-1/s1" },
  });
  await page.request.post("/__queue", {
    data: { id: "s2", ask: "Add dark mode", status: "ready", folder: "/w/app-1/s2" },
  });
  await page.request.post("/__storage", { data: { leftover: ["/w/app-1/old"] } });
  await page.goto("/#/settings");
  const panel = page.getByRole("region", { name: "Storage" });
  await expect(
    panel.getByText("Task folders take 1.8 GB. 40.0 GB is free on this disk."),
  ).toBeVisible();
  await expect(
    panel.getByText("Stopped and cancelled tasks' folders are removed after 7 days.", {
      exact: false,
    }),
  ).toBeVisible();
  await expect(panel.getByText("shop · Stopped · 750 MB")).toBeVisible();
  await expect(panel.getByText("shop · Ready to merge · 750 MB")).toBeVisible();
  // A task ready to merge keeps its folder: no Remove for it.
  await expect(panel.getByRole("button", { name: /Remove the task Add dark mode/ })).toHaveCount(0);
  await panel
    .getByRole("button", { name: "Remove the task Try the new parser and its folder" })
    .click();
  await expect(panel.getByText("Try the new parser")).toHaveCount(0);
  await panel.getByRole("button", { name: "Remove the left-over folder /w/app-1/old" }).click();
  await expect(panel.getByText("A folder no task uses")).toHaveCount(0);
  const sent = (await calls(page)).filter(
    (c) => c.method !== "GET" && c.path.startsWith("/api/queue"),
  );
  expect(sent.map((c) => [c.method, c.path, c.body])).toEqual([
    ["DELETE", "/api/queue/s1", undefined],
    ["POST", "/api/queue/storage/remove", { folder: "/w/app-1/old" }],
  ]);
});

test("a nearly full disk is said in Settings and on the waiting task", async ({ page }) => {
  await page.request.post("/__storage", { data: { free: 1.2 * 1024 ** 3 } });
  await page.request.post("/__queue", {
    data: {
      id: "d1",
      ask: "Add a footer",
      status: "blocked",
      wait: { kind: "disk", free: 1.2 * 1024 ** 3, need: 2 * 1024 ** 3 },
      note: "Only 1.2 GB is free on the disk, and a new task folder needs at least 2.0 GB.",
    },
  });
  await page.goto("/#/settings");
  await expect(
    page
      .getByRole("region", { name: "Storage" })
      .getByText("New tasks wait until there's more room."),
  ).toBeVisible();
  await page.goto(`/#/p/${encodeURIComponent(shop)}/tasks`);
  await expect(page.getByText("Disk nearly full: free some space, and it starts")).toBeVisible();
});
