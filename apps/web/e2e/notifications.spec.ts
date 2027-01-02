import { expect, type Page, test } from "@playwright/test";

type Call = { method: string; path: string; body?: Record<string, unknown> };
const calls = async (page: Page): Promise<Call[]> =>
  (await page.request.get("/__calls")).json() as Promise<Call[]>;
const all = { needsYou: true, ready: true, stopped: true };

/**
 * The browser's permission prompt and its push service, which a test browser has neither of,
 * stand in here; everything else is the real app with its real service worker. What the worker
 * does with a push is tested in src/sw.test.ts. The answer to
 * the prompt and the subscription are kept in the page's storage, so they last across a reload.
 */
async function fakePush(page: Page, permission: NotificationPermission = "default") {
  await page.addInitScript((start) => {
    const store = localStorage;
    if (!store.getItem("t.permission")) store.setItem("t.permission", start);
    Object.defineProperty(Notification, "permission", {
      configurable: true,
      get: () => store.getItem("t.permission"),
    });
    Notification.requestPermission = async () => {
      store.setItem("t.permission", "granted");
      return "granted";
    };
    const subscription = (key: string) => ({
      endpoint: "https://fcm.googleapis.com/fcm/send/e2e-device",
      options: {
        applicationServerKey: Uint8Array.from(
          atob(key.replaceAll("-", "+").replaceAll("_", "/")),
          (c) => c.charCodeAt(0),
        ).buffer,
      },
      toJSON: () => ({
        endpoint: "https://fcm.googleapis.com/fcm/send/e2e-device",
        keys: { p256dh: "BPk", auth: "QQ" },
      }),
      unsubscribe: async () => {
        store.removeItem("t.sub");
        return true;
      },
    });
    PushManager.prototype.getSubscription = async () => {
      const key = store.getItem("t.sub");
      return (key ? subscription(key) : null) as unknown as PushSubscription;
    };
    PushManager.prototype.subscribe = async (options) => {
      // The app passes the key as base64url text, which browsers take as it is.
      const key = String(options?.applicationServerKey ?? "");
      store.setItem("t.sub", key);
      return subscription(key) as unknown as PushSubscription;
    };
  }, permission);
}

/** Opens the app and waits for its service worker, as a person who opened it a moment ago. */
async function open(page: Page, hash: string) {
  await page.goto(`/${hash}`);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.reload();
}

test.beforeEach(async ({ page }) => {
  await page.request.post("/__reset");
  page.on("pageerror", (error) => {
    throw error;
  });
});

test("Home offers notifications once, and Turn on adds this device for every kind", async ({
  page,
}, info) => {
  await fakePush(page);
  await open(page, "#/");
  const hint = page.getByRole("region", { name: "Notifications" });
  await expect(
    hint.getByText("Get a notification on this device when a task needs you"),
  ).toBeVisible();
  await hint.getByRole("button", { name: "Turn on" }).click();
  await expect(hint.getByText("Notifications are on for this device.")).toBeVisible();
  const sent = (await calls(page)).filter((c) => c.path === "/api/push/devices");
  expect(sent).toEqual([
    {
      method: "PUT",
      path: "/api/push/devices",
      body: {
        subscription: {
          endpoint: "https://fcm.googleapis.com/fcm/send/e2e-device",
          keys: { p256dh: "BPk", auth: "QQ" },
        },
        name: info.project.name === "phone" ? "Chrome on Android" : "Chrome on Windows",
        kinds: all,
      },
    },
  ]);
  await hint.getByRole("button", { name: "OK" }).click();
  await expect(hint).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("region", { name: "Projects" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Notifications" })).toHaveCount(0);

  // Settings shows it on, for this device.
  await page.goto("/#/settings");
  await expect(page.getByRole("checkbox", { name: /Needs you/ })).toBeChecked();
});

test("Not now on Home hides the offer for good", async ({ page }) => {
  await fakePush(page);
  await open(page, "#/");
  const hint = page.getByRole("region", { name: "Notifications" });
  await hint.getByRole("button", { name: "Not now" }).click();
  await expect(hint).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("region", { name: "Projects" })).toBeVisible();
  await expect(hint).toHaveCount(0);
  expect((await calls(page)).filter((c) => c.path === "/api/push/devices")).toEqual([]);
});

test("Settings picks what this device hears, tests it, removes another and turns off", async ({
  page,
}) => {
  await fakePush(page);
  await page.request.put("/api/push/devices", {
    data: {
      subscription: { endpoint: "https://web.push.apple.com/mac" },
      name: "Safari on Mac",
      kinds: all,
    },
  });
  await open(page, "#/settings");
  const panel = page.getByRole("region", { name: "Notifications" });
  await expect(panel.getByText("Safari on Mac")).toBeVisible();
  await panel.getByRole("button", { name: "Turn on for this device" }).click();
  const stopped = panel.getByRole("checkbox", { name: /Stopped/ });
  await expect(stopped).toBeChecked();
  await stopped.uncheck();
  await expect(stopped).not.toBeChecked();
  const puts = (await calls(page)).filter(
    (c) => c.method === "PUT" && c.path === "/api/push/devices",
  );
  expect(puts.at(-1)?.body?.kinds).toEqual({ ...all, stopped: false });

  await panel.getByRole("button", { name: "Send a test" }).click();
  await expect(
    panel.getByText("Sent. It should show on this device in a few seconds."),
  ).toBeVisible();

  await panel.getByRole("button", { name: "Remove Safari on Mac" }).click();
  await expect(panel.getByText("Safari on Mac")).toHaveCount(0);

  await panel.getByRole("button", { name: "Turn off for this device" }).click();
  await expect(panel.getByRole("button", { name: "Turn on for this device" })).toBeVisible();
  const deletes = (await calls(page)).filter((c) => c.method === "DELETE");
  expect(deletes).toHaveLength(2);
  await page.reload();
  await expect(panel.getByRole("button", { name: "Turn on for this device" })).toBeVisible();
});

test("the app says which task it shows while in front, so a finished one isn't told twice", async ({
  page,
}) => {
  const said = async () =>
    (await calls(page)).filter((c) => c.path === "/api/push/presence").map((c) => c.body);
  await page.goto("/#/chats/t1");
  await expect.poll(said).toContainEqual({ looking: "t1" });
  await page.goto("/#/settings");
  await expect.poll(said).toContainEqual({});
});

test("blocked notifications say how to allow them, and Home doesn't offer them", async ({
  page,
}) => {
  await fakePush(page, "denied");
  await open(page, "#/settings");
  const panel = page.getByRole("region", { name: "Notifications" });
  await expect(
    panel.getByText("Notifications are blocked for Crosswise in this browser."),
  ).toBeVisible();
  await expect(panel.getByRole("button", { name: "Turn on for this device" })).toHaveCount(0);
  await page.goto("/#/");
  await expect(page.getByRole("region", { name: "Projects" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Notifications" })).toHaveCount(0);
});
