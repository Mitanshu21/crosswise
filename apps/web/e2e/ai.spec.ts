import { expect, type Page, test } from "@playwright/test";

type Call = { method: string; path: string; body?: Record<string, unknown> };
const calls = async (page: Page): Promise<Call[]> =>
  (await page.request.get("/__calls")).json() as Promise<Call[]>;
const aiAre = (page: Page, routes: Record<string, string>) =>
  page.request.post("/__ai", { data: routes });

test.beforeEach(async ({ page }) => {
  await page.request.post("/__reset");
  page.on("pageerror", (error) => {
    throw error;
  });
});

test("with no AI set up, Home asks you to pick one and takes you to Settings", async ({ page }) => {
  await aiAre(page, { claude: "off", gpt: "off" });
  await page.goto("/#/");
  await expect(
    page.getByRole("heading", { name: "Pick the AI Crosswise works with" }),
  ).toBeVisible();
  // No box to type into that would only fail.
  await expect(page.getByLabel("What should Crosswise do?")).toHaveCount(0);
  await page.getByRole("button", { name: "Set up your AIs" }).click();
  await expect(page).toHaveURL(/#\/settings$/);
  await expect(page.getByRole("heading", { name: "Your AIs" })).toBeVisible();
  for (const name of ["Claude", "GPT"]) {
    const card = page.getByRole("group", { name: `How Crosswise reaches ${name}` });
    await expect(card.getByText("Off", { exact: true }).first()).toBeVisible();
  }
});

test("with one AI, there's no one to pick and Settings says the other is off", async ({ page }) => {
  await aiAre(page, { claude: "subscription", gpt: "off" });
  await page.goto("/#/");
  await expect(page.getByLabel("What should Crosswise do?")).toBeVisible();
  await expect(page.getByRole("group", { name: "Who does the work" })).toHaveCount(0);
  await page.goto("/#/settings");
  const claude = page.getByRole("group", { name: "How Crosswise reaches Claude" });
  await expect(claude.getByText("Claude Code is signed in.")).toBeVisible();
  await expect(claude.getByText("Working")).toBeVisible();
  const gpt = page.getByRole("group", { name: "How Crosswise reaches GPT" });
  await expect(gpt.getByRole("radio", { name: /^Off/ })).toBeChecked();
});

test("switches to GPT with an API key, restarts, and the app follows", async ({ page }) => {
  await page.goto("/#/settings");
  const claude = page.getByRole("group", { name: "How Crosswise reaches Claude" });
  const gpt = page.getByRole("group", { name: "How Crosswise reaches GPT" });
  await expect(gpt.getByText("Codex is signed in.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save and restart" })).toHaveCount(0);

  // Both off can't be saved.
  await claude.getByRole("radio", { name: /^Off/ }).check();
  await gpt.getByRole("radio", { name: /^Off/ }).check();
  await expect(page.getByText("Keep at least one AI on.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save and restart" })).toBeDisabled();

  await gpt.getByRole("radio", { name: /^OpenAI API key/ }).check();
  const key = gpt.getByRole("textbox", { name: "OpenAI API key" });
  await expect(key).toHaveAttribute("type", "password");
  await key.fill("sk-proj-0123456789abcdefghijQRST");
  await expect(page.getByText(/Commands running in Terminal stop/)).toBeVisible();
  await page.getByRole("button", { name: "Save and restart" }).click();
  await expect(
    page.getByText("Restarting Crosswise to use your AIs.", { exact: false }),
  ).toBeVisible();

  // Back up, with the new choice in place and the key shown by its last four characters only.
  await expect(
    gpt.getByText("Your OpenAI API key works. Its use is billed to that key."),
  ).toBeVisible({
    timeout: 15_000,
  });
  await expect(claude.getByText("Off", { exact: true }).first()).toBeVisible();
  await expect(gpt.getByRole("textbox", { name: "OpenAI API key" })).toHaveAttribute(
    "placeholder",
    "Saved key ending in QRST",
  );
  const saved = (await calls(page)).find((c) => c.method === "PUT" && c.path === "/api/ai");
  expect(saved?.body).toEqual({
    claude: { route: "off" },
    gpt: { route: "key", key: "sk-proj-0123456789abcdefghijQRST" },
  });

  // Home has GPT alone now, so there's no one to pick.
  await page.goto("/#/");
  await expect(page.getByLabel("What should Crosswise do?")).toBeVisible();
  await expect(page.getByRole("group", { name: "Who does the work" })).toHaveCount(0);
});
