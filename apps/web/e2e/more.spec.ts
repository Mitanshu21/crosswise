import { expect, type Locator, type Page, test } from "@playwright/test";

type Call = { method: string; path: string; body?: Record<string, unknown> };
const calls = async (page: Page): Promise<Call[]> =>
  (await page.request.get("/__calls")).json() as Promise<Call[]>;
const shop = "/home/mit/shop";
const tasks = `/#/p/${encodeURIComponent(shop)}/tasks`;

test.beforeEach(async ({ page }) => {
  await page.request.post("/__reset");
  page.on("pageerror", (error) => {
    throw error;
  });
});

test("a task just given can be opened, rewritten and added to", async ({ page }, info) => {
  // A phone's Enter adds a line, so there the buttons send; at a keyboard, Enter does.
  const phone = info.project.name === "phone";
  const send = async (box: Locator, button: string) =>
    phone ? page.getByRole("button", { name: button, exact: true }).click() : box.press("Enter");
  await page.goto(tasks);
  const box = page.getByLabel("Ask about shop, or describe a change");
  await box.fill("Make the checkout button green");
  await send(box, "Send");
  await expect(
    page.getByRole("status").filter({ hasText: "Added “Make the checkout button green”" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Open it", exact: true }).click();

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const edit = page.getByLabel("The task");
  await edit.fill("Make the checkout button dark green");
  await send(edit, "Save");
  await expect(
    page.getByRole("heading", { name: "Make the checkout button dark green" }),
  ).toBeVisible();

  const more = page.getByLabel("Add to this task");
  await expect(page.getByText("It starts with this added.")).toBeVisible();
  await more.fill("Keep the text white");
  await send(more, "Add");
  await expect(page.getByText("You added")).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "Keep the text white" })).toBeVisible();
  await expect(more).toHaveValue("");

  const sent = (await calls(page)).filter((c) => /^\/api\/queue\/[^/]+(\/more)?$/.test(c.path));
  expect(sent.map((c) => [c.method, c.body])).toEqual([
    ["PUT", { ask: "Make the checkout button dark green" }],
    ["POST", { text: "Keep the text white" }],
  ]);
});

test("a running task says what adding does, and can't be rewritten", async ({ page }, info) => {
  await page.request.post("/__queue", {
    data: { id: "r1", ask: "Add a size chart", status: "editing", folder: "/w/r1" },
  });
  await page.goto(`${tasks}/r1`);
  await expect(page.getByText("It stops what it's doing and carries on with this.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
  const more = page.getByLabel("Add to this task");
  await more.fill("Show it in cm and inches");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  // The list can show it a moment before the box empties, so look for it in the list.
  await expect(
    page.getByRole("listitem").filter({ hasText: "Show it in cm and inches" }),
  ).toBeVisible();
  await expect(more).toHaveValue("");
  await page.screenshot({ path: `test-results/screens/${info.project.name}-add-to-task.png` });
});
