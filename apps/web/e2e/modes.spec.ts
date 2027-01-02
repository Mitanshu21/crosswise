import { expect, type Page, test } from "@playwright/test";

type Call = { method: string; path: string; body?: Record<string, unknown> };
const calls = async (page: Page): Promise<Call[]> =>
  (await page.request.get("/__calls")).json() as Promise<Call[]>;
const shop = "/home/mit/shop";
const project = `/#/p/${encodeURIComponent(shop)}`;

test.beforeEach(async ({ page }) => {
  await page.request.post("/__reset");
  page.on("pageerror", (error) => {
    throw error;
  });
});

test("Project settings pick how commands are approved: Ask, Auto or Trusted", async ({ page }) => {
  await page.goto(`${project}/tasks`);
  await page.getByRole("button", { name: "Project settings" }).click();
  const group = page.getByRole("radiogroup", { name: "Approvals" });
  await expect(group.getByRole("radio", { name: /^Ask/ })).toHaveAttribute("aria-checked", "true");
  await expect(group.getByText("checks each command and runs it when it's routine")).toBeVisible();
  await expect(page.getByText("A change applies at once, to running tasks too")).toBeVisible();
  await group.getByRole("radio", { name: /^Auto/ }).click();
  await expect(group.getByRole("radio", { name: /^Auto/ })).toHaveAttribute("aria-checked", "true");
  await group.getByRole("radio", { name: /^Trusted/ }).click();
  await expect(group.getByRole("radio", { name: /^Trusted/ })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  const saved = (await calls(page)).filter((c) => c.path === "/api/queue/settings");
  expect(saved.map((c) => c.body?.approvals)).toEqual(["auto", "trusted"]);
  expect(saved[0]?.body?.project).toBe(shop);
});

test("an approval shows what the command is for, in the AI's words", async ({ page }) => {
  await page.goto("/#/chats/t1");
  await page.request.post("/__approval", {
    data: {
      id: "ap1",
      taskId: "t1",
      tool: "run_command",
      input: {
        command: "node scripts/seed.js",
        purpose: "Fills the test database with sample rows",
      },
      standing: { folder: shop, project: shop },
    },
  });
  await expect(page.getByText("node scripts/seed.js")).toBeVisible();
  await expect(page.getByText("What it's for, as the AI says:")).toBeVisible();
  await expect(page.getByText("Fills the test database with sample rows")).toBeVisible();
});

test("a coding task lists what ran without asking, and what was refused and how to allow it", async ({
  page,
}) => {
  await page.request.post("/__queue", {
    data: {
      id: "m1",
      ask: "Seed the database",
      status: "ready",
      attempts: [
        {
          refused: [],
          declined: ["rm a.txt"],
          approved: [
            { command: "node -e 1", by: "reviewer", purpose: "Checks that node runs" },
            { command: "touch c.txt", by: "trusted" },
          ],
        },
      ],
    },
  });
  await page.goto(`${project}/tasks/m1`);
  await page.getByText("2 commands ran without asking").click();
  await expect(page.getByText("node -e 1")).toBeVisible();
  await expect(
    page.getByText("GPT found it safe (Auto) · The AI said: Checks that node runs"),
  ).toBeVisible();
  await expect(page.getByText("The project is Trusted")).toBeVisible();
  await expect(
    page.getByText("set Approvals to Auto or Trusted in Project settings"),
  ).toBeVisible();
});

test("a chat lists the commands that ran without asking", async ({ page }) => {
  await page.goto("/#/chats/t1");
  await page.request.post("/__work", {
    data: {
      task: {
        id: "t1",
        approved: [{ tool: "run_command", command: "pnpm dev", by: "trusted", at: 1 }],
      },
    },
  });
  await page.getByText("1 command ran without asking").click();
  await expect(page.getByText("pnpm dev")).toBeVisible();
  await expect(page.getByText("The project is Trusted")).toBeVisible();
});
