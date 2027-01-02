import { expect, type Page, test } from "@playwright/test";

type Call = { method: string; path: string; auth?: string };
const calls = async (page: Page): Promise<Call[]> =>
  (await page.request.get("/__calls")).json() as Promise<Call[]>;
const isPhone = () => test.info().project.name === "phone";

test.beforeEach(async ({ page }) => {
  await page.request.post("/__reset");
  page.on("pageerror", (error) => {
    throw error;
  });
});

test("the guide is one press from Home and the menu, and says what's left to do", async ({
  page,
}) => {
  await page.goto("/#/");
  await page.getByRole("button", { name: "Use Crosswise on your phone →" }).click();
  await expect(page).toHaveURL(/#\/phone$/);
  await expect(page.getByRole("heading", { name: "Use on your phone" })).toBeVisible();

  await page.goto("/#/");
  if (isPhone()) await page.getByRole("button", { name: "Menu" }).click();
  await page
    .getByRole("button", { name: "Use on your phone", exact: true })
    .filter({ visible: true })
    .click();
  await expect(page).toHaveURL(/#\/phone$/);

  const steps = page.getByRole("list", { name: "Steps" });
  await expect(steps.getByText("Tailscale is on, as mac.tail1234.ts.net")).toBeVisible();
  await expect(steps.getByText("Crosswise is shared with your devices")).toBeVisible();
  // The phone is off Tailscale: that step says so, and what to do.
  await expect(steps.getByText("pixel-7 is off Tailscale")).toBeVisible();
  await expect(steps.getByText("Open Tailscale on pixel-7 and connect.")).toBeVisible();
});

test("shows the link and a QR code, and copies the link", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/#/phone");
  await expect(page.getByRole("link", { name: "https://mac.tail1234.ts.net/" })).toBeVisible();
  await page.getByRole("button", { name: "Copy link" }).click();
  await expect(page.getByRole("button", { name: "Copy link" })).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "https://mac.tail1234.ts.net/",
  );
  await page.getByRole("button", { name: "Show QR code" }).click();
  const qr = page.getByRole("img", { name: "QR code for your phone" });
  await expect(qr).toBeVisible();
  const box = await qr.boundingBox();
  expect(box?.width).toBeGreaterThan(150);
  await expect(page.getByText("Add it to your home screen")).toBeVisible();
  await page.getByText("Phone can't open the link?").click();
  await expect(page.getByText("http://100.101.102.103:8787/")).toBeVisible();
});

test("a link from the QR code signs the phone in and leaves no token in the address", async ({
  page,
}) => {
  await page.goto("/#token=s3cret-token");
  await expect(page).toHaveURL(/#\/$/);
  await expect(page.getByRole("textbox", { name: "What should Crosswise do?" })).toBeVisible();
  await expect
    .poll(async () => (await calls(page)).filter((c) => c.auth === "Bearer s3cret-token").length)
    .toBeGreaterThan(0);
  expect(page.url()).not.toContain("s3cret-token");
});

test("turns phone access on with one press and a restart, then shows the link", async ({
  page,
}) => {
  await page.request.post("/__phone", { data: { shared: false } });
  await page.goto("/#/phone");
  const steps = page.getByRole("list", { name: "Steps" });
  await expect(steps.getByText("Share Crosswise with your devices")).toBeVisible();
  // No command to type: a button does it.
  await expect(page.getByText("pnpm start --phone")).toHaveCount(0);
  await page.getByRole("button", { name: "Turn on phone access" }).click();
  await expect(page.getByText(/Crosswise restarts to do this/)).toBeVisible();
  await page.getByRole("button", { name: "Turn on and restart" }).click();
  await expect(page.getByText("Restarting Crosswise to turn on phone access…")).toBeVisible();
  await expect(steps.getByText("Crosswise is shared with your devices")).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByRole("link", { name: "https://mac.tail1234.ts.net/" })).toBeVisible();
  // The new token is kept, so this browser goes on working.
  expect(await page.evaluate(() => localStorage.getItem("crosswise.token"))).toBe("e2e-token");
  const posted = (await calls(page)).filter((c) => c.path === "/api/phone/access");
  expect(posted).toHaveLength(1);
  // Turning it off asks first.
  await page.getByRole("button", { name: "Turn off phone access" }).click();
  await expect(page.getByText(/lose access until you turn it on again/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("button", { name: "Turn off phone access" })).toBeVisible();
});
