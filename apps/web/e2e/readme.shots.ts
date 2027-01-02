import { expect, type Page, test } from "@playwright/test";

/**
 * The README's pictures, from the built app with made-up demo data (CROSSWISE_DEMO=1). Run with
 * `pnpm --filter @crosswise/web shots`; they're saved as PNG in test-results/readme, and the
 * README uses them as lossless WebP in docs/screens (`cwebp -lossless -z 9`).
 */
const shop = "/Users/you/code/shop";
const save = (page: Page, name: string) =>
  page.screenshot({ path: `test-results/readme/${name}.png`, animations: "disabled" });
const agent = (page: Page, agentId: string, vendor: string, state: string, label: string) =>
  page.request.post("/__work", {
    data: {
      events: [
        { type: "agent.state", taskId: agentId.split(":")[0], agentId, vendor, state, label },
      ],
    },
  });

test.beforeEach(async ({ page }) => {
  await page.request.post("/__reset");
  page.on("pageerror", (error) => {
    throw error;
  });
});

test("home", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop");
  // The notifications offer shows once per device, so the picture shows Home as it is after it.
  await page.addInitScript(() => localStorage.setItem("crosswise.notifyHint", "1"));
  await page.goto("/#/");
  await expect(page.getByText("Add sign in with Google").first()).toBeVisible();
  await save(page, "home");
});

test("a task, tested and reviewed, ready to merge", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop");
  await page.goto(`/#/p/${encodeURIComponent(shop)}/tasks/d1`);
  await expect(page.getByRole("button", { name: "Merge into main" })).toBeVisible();
  // The other task in this project is being reviewed, so the side shows who's at work.
  await agent(page, "d2:reviewer", "openai", "thinking", "Reading the change");
  await expect(page.getByText(/Reading the change|checking/).first()).toBeVisible();
  await save(page, "task");
});

test("the live office", async ({ page }, info) => {
  await page.goto("/#/live");
  await expect(page.getByRole("region", { name: "The office" })).toBeVisible();
  await agent(page, "d2:doer", "anthropic", "done", "Done");
  await agent(page, "d2:reviewer", "openai", "thinking", "Reading the change");
  await agent(page, "d3:doer", "openai", "tool", "Editing CHANGELOG.md");
  await expect(page.getByText(/2 working/)).toBeVisible();
  // Let the people walk to their places, as someone opening the page would see them.
  await page.waitForTimeout(1500);
  await save(page, info.project.name === "phone" ? "phone-office" : "office");
});

test("Settings, with the AIs you use", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop");
  await page.goto("/#/settings");
  await expect(page.getByText("Codex is signed in.")).toBeVisible();
  // Down to Check again, under the two AIs, so the picture ends where that part does.
  const end = await page.getByRole("button", { name: "Check again" }).boundingBox();
  await page.screenshot({
    path: "test-results/readme/settings.png",
    clip: {
      x: 0,
      y: 0,
      width: 1280,
      height: Math.ceil((end?.y ?? 660) + (end?.height ?? 36) + 28),
    },
  });
});

test("a project on a phone", async ({ page }, info) => {
  test.skip(info.project.name !== "phone");
  await page.goto(`/#/p/${encodeURIComponent(shop)}/tasks`);
  await expect(page.getByText("Fix the cart total when a coupon is removed")).toBeVisible();
  await save(page, "phone-project");
});
