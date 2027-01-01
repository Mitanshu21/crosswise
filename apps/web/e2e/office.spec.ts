import { expect, type Page, test } from "@playwright/test";

type Call = { method: string; path: string };
const calls = async (page: Page): Promise<Call[]> =>
  (await page.request.get("/__calls")).json() as Promise<Call[]>;
const work = (page: Page, data: Record<string, unknown>) => page.request.post("/__work", { data });
const event = (agentId: string, patch: Record<string, unknown>) => ({
  taskId: agentId.split(":")[0],
  agentId,
  vendor: agentId.endsWith(":reviewer") ? "openai" : "anthropic",
  ...patch,
});
const hasWebGL = (page: Page) =>
  page.evaluate(() => {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  });

test.beforeEach(async ({ page }) => {
  await page.request.post("/__reset");
  page.on("pageerror", (error) => {
    throw error;
  });
});

test("an empty office says how to get someone working", async ({ page }) => {
  await page.goto("/#/live");
  await expect(page.getByRole("heading", { name: "Nobody's working right now" })).toBeVisible();
  await page.getByRole("button", { name: "Go to projects" }).click();
  await expect(page).toHaveURL(/#\/$/);
});

test("an AI at work gets a desk, the checker comes over, and a click explains it", async ({
  page,
}) => {
  await page.goto("/#/live");
  await expect(page.getByRole("heading", { name: "Nobody's working right now" })).toBeVisible();
  await work(page, {
    task: { id: "w9", ask: "Fix the cart total", status: "working" },
    events: [
      event("w9:doer", { type: "agent.started", role: "doer" }),
      event("w9:doer", { type: "agent.state", state: "tool", label: "Editing cart.ts" }),
      event("w9:doer", { type: "usage", inputTokens: 30_000, outputTokens: 12_000 }),
    ],
  });
  await expect(page.getByRole("heading", { name: "Nobody's working right now" })).toHaveCount(0);
  await expect(page.getByText(/working · 42K tokens/)).toBeVisible();

  const office = page.getByRole("region", { name: "The office" });
  const webgl = await hasWebGL(page);
  if (webgl) {
    const sign = office.getByRole("button", {
      name: "Fix the cart total: Claude is working on it",
    });
    await expect(sign).toBeVisible();
    // The office placed the sign over its desk, inside the view.
    await expect(sign.locator("xpath=..")).toHaveCSS("opacity", "1");
    const box = await office.boundingBox();
    const at = await sign.boundingBox();
    if (!box || !at) throw new Error("no layout");
    expect(at.x).toBeGreaterThanOrEqual(box.x);
    expect(at.x + at.width).toBeLessThanOrEqual(box.x + box.width + 1);
    expect(at.y).toBeGreaterThanOrEqual(box.y);
    await sign.click();
  } else {
    await expect(page.getByText(/needs WebGL/)).toBeVisible();
    await page
      .getByRole("list", { name: "Who's working on what" })
      .getByRole("button", { name: /Fix the cart total/ })
      .click();
  }
  const card = page.getByRole("complementary", { name: "Claude, at work" });
  await expect(card).toContainText(
    "Claude is on it. Now: Editing cart.ts. GPT checks it when it's done.",
  );
  await expect(card).toContainText("42K");
  // On a phone the card is a sheet at the bottom, inside the screen.
  const sheet = await card.boundingBox();
  const viewport = page.viewportSize();
  if (!sheet || !viewport) throw new Error("no layout");
  expect(sheet.y + sheet.height).toBeLessThanOrEqual(viewport.height + 1);

  // The doer hands over; the card follows, now about the checker.
  await work(page, {
    events: [
      event("w9:doer", { type: "agent.state", state: "done", label: "Done" }),
      event("w9:reviewer", { type: "agent.started", role: "reviewer" }),
      event("w9:reviewer", { type: "agent.state", state: "thinking", label: "Reading the change" }),
    ],
  });
  await expect(
    page.getByRole("complementary", { name: "GPT, checking Claude's work" }),
  ).toBeVisible();
  if (webgl) {
    await expect(
      office.getByRole("button", { name: "Fix the cart total: GPT is checking it" }),
    ).toBeVisible();
  }
  await page.keyboard.press("Escape");
  await expect(page.getByRole("complementary", { name: /checking|at work/ })).toHaveCount(0);
});

test("Stop asks first, then stops the task", async ({ page }) => {
  await page.goto("/#/live");
  await work(page, {
    task: { id: "w8", ask: "Rename the checkout button", status: "working" },
    events: [event("w8:doer", { type: "agent.state", state: "thinking", label: "Reading files" })],
  });
  const webgl = await hasWebGL(page);
  const target = webgl
    ? page
        .getByRole("region", { name: "The office" })
        .getByRole("button", { name: /^Rename the checkout button/ })
    : page
        .getByRole("list", { name: "Who's working on what" })
        .getByRole("button", { name: /Rename/ });
  await target.click();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(
    page.getByText("Stop this task? What it did so far stays, and it won't go on."),
  ).toBeVisible();
  expect((await calls(page)).some((c) => c.path.endsWith("/cancel"))).toBe(false);
  await page.getByRole("button", { name: "Stop task" }).click();
  await expect
    .poll(async () => (await calls(page)).filter((c) => c.path === "/api/tasks/w8/cancel").length)
    .toBe(1);
  await expect(page.getByRole("complementary", { name: "Claude, at work" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Nobody's working right now" })).toBeVisible();
});

test("a task that just finished rests on the couch with its own sign", async ({ page }) => {
  await work(page, { task: { id: "w7", ask: "Update the README", status: "done" } });
  await page.goto("/#/live");
  await expect(page.getByRole("heading", { name: "Nobody's working right now" })).toHaveCount(0);
  await expect(page.getByText("Nobody working right now")).toBeVisible();
  const webgl = await hasWebGL(page);
  const rest = webgl
    ? page
        .getByRole("region", { name: "The office" })
        .getByRole("button", { name: "Update the README: Done just now" })
    : page
        .getByRole("list", { name: "Who's working on what" })
        .getByRole("button", { name: /Update the README/ });
  await rest.click();
  const card = page.getByRole("complementary", { name: "Claude, finished" });
  await expect(card).toContainText("Claude finished just now. GPT checked it.");
  await expect(card.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await card.getByRole("button", { name: "Open task" }).click();
  await expect(page).toHaveURL(/#\/chats\/w7$/);
});

test("with one AI set up, the office says it checks its own work", async ({ page }) => {
  await page.request.post("/__ai", { data: { claude: "subscription", gpt: "off" } });
  await page.goto("/#/live");
  await expect(
    page.getByText("Only Claude is set up, so Claude checks its own work."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Add GPT in Settings" }).click();
  await expect(page).toHaveURL(/#\/settings$/);
});

test("the office with several tasks, saved as pictures to look at", async ({ page }, info) => {
  await work(page, { task: { id: "r1", ask: "Update the README", status: "done" } });
  await page.goto("/#/live");
  // Agent events go only to pages that are open, as from the real server.
  await expect(page.getByText("Nobody working right now")).toBeVisible();
  await work(page, {
    task: { id: "a1", ask: "Add sign in with Google", status: "working" },
    events: [event("a1:doer", { type: "agent.state", state: "tool", label: "Editing auth.ts" })],
  });
  await work(page, {
    task: { id: "a2", ask: "Fix the cart total", status: "working" },
    events: [
      event("a2:doer", { type: "agent.state", state: "done", label: "Done" }),
      event("a2:reviewer", { type: "agent.state", state: "thinking", label: "Reading the change" }),
    ],
  });
  await work(page, {
    task: {
      id: "a3",
      ask: "Search on the orders page",
      status: "working",
      verdicts: [
        {
          verdict: "revise",
          issues: [{ claim: "c", problem: "Empty search shows no orders", evidence: "e" }],
          confidence: 0.8,
        },
      ],
    },
    events: [
      event("a3:reviewer", {
        type: "agent.state",
        state: "waiting",
        label: "Waiting for revision",
      }),
      event("a3:doer", { type: "agent.state", state: "thinking", label: "Revising result" }),
    ],
  });
  await expect(page.getByText(/3 working/)).toBeVisible();
  const webgl = await hasWebGL(page);
  const office = page.getByRole("region", { name: "The office" });
  const target = webgl
    ? office.getByRole("button", { name: "Fix the cart total: GPT is checking it" })
    : page
        .getByRole("list", { name: "Who's working on what" })
        .getByRole("button", { name: /Fix the cart total/ });
  if (webgl) {
    await expect(target.locator("xpath=..")).toHaveCSS("opacity", "1");
    await expect(office.getByText("Must fix: Empty search shows no orders")).toBeAttached();
    // Let the people settle for a moment, as someone opening the page would see them.
    await page.waitForTimeout(800);
  }
  const shot = async (name: string) => {
    const png = await page.screenshot({
      path: `test-results/screens/${info.project.name}-${name}.png`,
      fullPage: true,
    });
    if (process.env.CROSSWISE_PRINT_SCREENS) {
      const jpg = await page.screenshot({ type: "jpeg", quality: 45, scale: "css" });
      console.log(`SCREEN ${info.project.name}-${name} ${jpg.toString("base64")}`);
    }
    return png;
  };
  await shot("office");
  await target.click();
  await expect(
    page.getByRole("complementary", { name: "GPT, checking Claude's work" }),
  ).toBeVisible();
  await shot("card");
});
