import { expect, type Page, test } from "@playwright/test";

type Call = { method: string; path: string; body?: Record<string, unknown> };
const calls = async (page: Page): Promise<Call[]> =>
  (await page.request.get("/__calls")).json() as Promise<Call[]>;
const shop = "/home/mit/shop";
const ask = (page: Page, id: string, command: string, risk?: string) =>
  page.request.post("/__approval", {
    data: {
      id,
      taskId: "t1",
      tool: "run_command",
      input: { command },
      standing: {
        folder: shop,
        project: shop,
        ...(risk ? { risk } : { pattern: `${command.split(" ").slice(0, 2).join(" ")} *` }),
      },
    },
  });

test.beforeEach(async ({ page }) => {
  await page.request.post("/__reset");
  page.on("pageerror", (error) => {
    throw error;
  });
});

test("a command asks Allow once, Always allow, or Deny, and Settings lists what was saved", async ({
  page,
}) => {
  await page.goto("/#/chats/t1");
  await ask(page, "ap1", "node scripts/seed.js --small");
  await expect(page.getByText("node scripts/seed.js --small")).toBeVisible();
  await expect(page.getByRole("button", { name: "Allow once" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Deny" })).toBeVisible();
  await page.getByRole("button", { name: "Always allow…" }).click();
  // The narrowest choice comes first: this exact command, in this project.
  await expect(page.getByRole("radio", { name: /Exactly/ })).toBeChecked();
  await expect(page.getByRole("radio", { name: "In shop" })).toBeChecked();
  await page.getByRole("radio", { name: /Any node scripts\/seed\.js \*/ }).check();
  await page.getByRole("radio", { name: /In all projects/ }).check();
  await page.getByRole("button", { name: "Allow and save" }).click();
  await expect(page.getByRole("button", { name: "Allow once" })).toHaveCount(0);
  const sent = (await calls(page)).filter((c) => c.path === "/api/approvals/ap1");
  expect(sent.map((c) => c.body)).toEqual([
    { approved: true, remember: { pattern: true, everywhere: true } },
  ]);

  await page.goto("/#/settings");
  const panel = page.getByRole("region", { name: "Commands that run without asking" });
  await expect(panel.getByText("node scripts/seed.js *")).toBeVisible();
  await expect(panel.getByText(/with any plain words after it, in every project/)).toBeVisible();
  await expect(
    panel.getByText(/These never ask: ones that only read inside the project/),
  ).toBeVisible();
});

test("a command that always asks says why, with no Always allow", async ({ page }) => {
  await page.goto("/#/chats/t1");
  await ask(page, "ap2", "rm -rf dist", "rm deletes files");
  await expect(page.getByText("This command always asks, because rm deletes files.")).toBeVisible();
  await expect(page.getByRole("button", { name: /Always allow/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Deny" }).click();
  await expect(page.getByText("rm -rf dist")).toHaveCount(0);
  const sent = (await calls(page)).filter((c) => c.path === "/api/approvals/ap2");
  expect(sent.map((c) => c.body)).toEqual([{ approved: false }]);
});
