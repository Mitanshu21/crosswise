import { expect, type Page, test } from "@playwright/test";

type Call = { method: string; path: string; body?: Record<string, unknown> };

const calls = async (page: Page): Promise<Call[]> =>
  (await page.request.get("/__calls")).json() as Promise<Call[]>;
const posted = async (page: Page, path: string) =>
  (await calls(page)).filter((c) => c.method === "POST" && c.path === path);
const isPhone = () => test.info().project.name === "phone";

const shop = encodeURIComponent("/home/mit/shop");

/** The text shows in full: on screen, and not cut off with an ellipsis. */
async function expectWhole(text: ReturnType<Page["getByText"]>) {
  await expect(text).toBeVisible();
  const size = await text.evaluate((el) => ({
    width: el.clientWidth,
    scrollWidth: el.scrollWidth,
    height: el.clientHeight,
    scrollHeight: el.scrollHeight,
  }));
  const cut = size.scrollWidth > size.width + 1 || size.scrollHeight > size.height + 1;
  expect(cut, `the text is cut off: ${JSON.stringify(size)}`).toBe(false);
}

test.beforeEach(async ({ page }) => {
  await page.request.post("/__reset");
  // Any error the page throws fails the test it happened in.
  page.on("pageerror", (error) => {
    throw error;
  });
});

test.describe("why a task waits, and the fix", () => {
  test("Home names the reason and starts the task from the last commit", async ({ page }) => {
    await page.goto("/#/");
    const needs = page.getByRole("region", { name: "Needs you" });
    await expect(needs.getByText("Waiting", { exact: true })).toBeVisible();
    await expect(
      needs.getByText("shop · 31 uncommitted files, still changing: another app may be editing"),
    ).toBeVisible();
    await expect(needs.getByText("Waiting on you", { exact: true })).toHaveCount(0);
    await expectWhole(needs.getByText(/^shop · 31 uncommitted files/));

    await needs.getByRole("button", { name: "Use last commit" }).click();
    await expect.poll(() => posted(page, "/api/queue/w1/from-last-commit")).toHaveLength(1);
    // The task is queued now, so it leaves the list of things that need him.
    await expect(needs.getByText("Waiting", { exact: true })).toHaveCount(0);
  });

  test("a task that made no changes offers a chat, which opens with the answer on its way", async ({
    page,
  }) => {
    await page.goto("/#/");
    const needs = page.getByRole("region", { name: "Needs you" });
    await expect(needs.getByText("Stopped", { exact: true })).toBeVisible();
    await expectWhole(needs.getByText("shop · No changes made. To ask about the code, use Chat"));
    await needs.getByRole("button", { name: "Ask in Chat" }).click();
    await expect
      .poll(() => posted(page, "/api/tasks"))
      .toEqual([
        {
          method: "POST",
          path: "/api/tasks",
          body: { ask: "what tech stack we're using", project: "/home/mit/shop" },
        },
      ]);
    await expect(page).toHaveURL(/#\/chats\/c1$/);
  });

  test("the task's own view lists the files and both ways on", async ({ page }) => {
    await page.goto(`/#/p/${shop}/tasks/w1`);
    await expect(page.getByText("These 31 files aren't committed:")).toBeVisible();
    await expect(page.getByText("src/file19.ts")).toBeVisible();
    await expect(page.getByText("and 11 more")).toBeVisible();
    await page.getByRole("button", { name: "Check again" }).click();
    await expect.poll(() => posted(page, "/api/queue/w1/retry")).toHaveLength(1);
  });
});

test.describe("typing and keys", () => {
  test("the chat box sends on Enter at a keyboard, and adds a line with Shift+Enter", async ({
    page,
  }) => {
    await page.goto("/#/");
    const box = page.getByRole("textbox", { name: "What should Crosswise do?" });
    await box.click();
    await box.pressSequentially("First line");
    await box.press("Shift+Enter");
    await box.pressSequentially("second line");
    await expect(box).toHaveValue("First line\nsecond line");
    await expect.poll(() => posted(page, "/api/tasks")).toHaveLength(0);

    if (isPhone()) {
      // A phone keyboard's Enter is for new lines; the button sends.
      await box.press("Enter");
      await expect(box).toHaveValue("First line\nsecond line\n");
      await page.getByRole("button", { name: "Start" }).click();
    } else {
      await box.press("Enter");
    }
    await expect.poll(async () => (await posted(page, "/api/tasks")).length).toBe(1);
    const [sent] = await posted(page, "/api/tasks");
    expect(String(sent?.body?.ask).trim()).toBe("First line\nsecond line");
    await expect(page).toHaveURL(/#\/chats\/c1$/);
  });

  test("Enter that ends a word being composed, as in Japanese or Hindi, doesn't send", async ({
    page,
  }) => {
    test.skip(isPhone(), "Enter doesn't send on a phone at all");
    await page.goto("/#/");
    const box = page.getByRole("textbox", { name: "What should Crosswise do?" });
    await box.fill("नमस्ते");
    // What a browser sends while an input method is still composing.
    await box.dispatchEvent("keydown", { key: "Enter", isComposing: true, keyCode: 229 });
    await page.waitForTimeout(200);
    expect(await posted(page, "/api/tasks")).toHaveLength(0);
    await box.press("Enter");
    await expect.poll(async () => (await posted(page, "/api/tasks")).length).toBe(1);
  });

  test("the task box adds on Enter, and a question goes to a chat", async ({ page }) => {
    await page.goto(`/#/p/${shop}/tasks`);
    const box = page.getByRole("textbox", { name: "A coding task for shop" });
    // The task list below has its own Ask in Chat, for a task that made no changes.
    const form = page.locator("form").filter({ has: box });
    await expectWhole(
      page.getByText("31 uncommitted files, still changing: another app may be editing"),
    );
    await box.fill("Add a dark mode toggle");
    await expect(page.getByText(/This reads like a question/)).toHaveCount(0);
    if (isPhone()) await form.getByRole("button", { name: "Add to queue" }).click();
    else await box.press("Enter");
    await expect.poll(async () => (await posted(page, "/api/queue")).length).toBe(1);
    await expect(box).toHaveValue("");

    await box.fill("what tech stack we're using");
    await expect(page.getByText(/This reads like a question/)).toBeVisible();
    if (isPhone()) await form.getByRole("button", { name: "Ask in Chat" }).click();
    else await box.press("Enter");
    await expect.poll(async () => (await posted(page, "/api/tasks")).length).toBe(1);
    expect((await posted(page, "/api/queue")).length).toBe(1);
    await expect(page).toHaveURL(/#\/chats\/c1$/);
  });

  test("Tab reaches the chat box and its Start button", async ({ page }) => {
    test.skip(isPhone(), "a phone has no Tab key");
    await page.goto("/#/");
    const box = page.getByRole("textbox", { name: "What should Crosswise do?" });
    await box.fill("hello");
    await box.focus();
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
      if (
        await page
          .getByRole("button", { name: "Start" })
          .evaluate((b) => b === document.activeElement)
      )
        break;
    }
    await expect(page.getByRole("button", { name: "Start" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await posted(page, "/api/tasks")).length).toBe(1);
  });
});

test.describe("every screen", () => {
  const screens: Array<[string, string, string]> = [
    ["Home", "/#/", "What should Crosswise do?"],
    ["Needs you", "/#/needs", "Needs you"],
    ["Chats", "/#/chats", "Chats"],
    ["Settings", "/#/settings", "Settings"],
    ["Use on your phone", "/#/phone", "Tailscale is on, as mac.tail1234.ts.net"],
    ["Live agents", "/#/live", "agents"],
    ["Project tasks", `/#/p/${shop}/tasks`, "shop"],
    ["Project chat", `/#/p/${shop}/chat`, "shop"],
    ["Project changes", `/#/p/${shop}/changes`, "shop"],
    ["Project terminal", `/#/p/${shop}/terminal`, "shop"],
    ["Project preview", `/#/p/${shop}/preview`, "shop"],
    ["A chat", "/#/chats/t1", "Summarize my open PRs"],
  ];
  for (const [name, path, marker] of screens) {
    test(`${name} opens, fits the screen, and names every control`, async ({ page }) => {
      await page.goto(path);
      // The desktop sidebar is still in the page on a phone, hidden, so look for what shows.
      await expect(page.getByText(marker).filter({ visible: true }).first()).toBeVisible();
      // Nothing wider than the screen, so a phone never scrolls sideways.
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(1);
      // Every visible button and field can be found by what it's called.
      const unnamed = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("button, input, textarea, select, a[href]")]
          .filter((el) => el.offsetParent !== null)
          .filter((el) => {
            const label =
              el.getAttribute("aria-label") ??
              (el.id ? document.querySelector(`label[for="${el.id}"]`)?.textContent : null) ??
              el.closest("label")?.textContent ??
              el.getAttribute("title") ??
              el.textContent;
            return !label?.trim();
          })
          .map((el) => el.outerHTML.slice(0, 120)),
      );
      expect(unnamed).toEqual([]);
    });
  }

  test("the phone menu opens, moves between pages and closes", async ({ page }) => {
    test.skip(!isPhone(), "the menu is for small screens");
    await page.goto("/#/");
    await page.getByRole("button", { name: "Menu" }).click();
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("button", { name: "Chats" })
      .click();
    await expect(page).toHaveURL(/#\/chats$/);
    await expect(page.getByRole("button", { name: "Close menu" })).toHaveCount(0);
  });
});
