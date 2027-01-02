// A one-off check against a real push service: Google Chrome subscribes through Google's push
// service, Crosswise's own sender posts to it, and the real service worker shows what arrives.
// Run with the stand-in server up on 4173: xvfb-run node e2e/real-push.mjs
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { Push } from "../../server/dist/push.js";

const origin = "http://127.0.0.1:4173";
// A profile of its own: Chrome gives private windows no push.
const context = await chromium.launchPersistentContext(await mkdtemp(join(tmpdir(), "chrome-")), {
  channel: "chrome",
  headless: false,
  permissions: ["notifications"],
});
const page = context.pages()[0] ?? (await context.newPage());
await page.goto(`${origin}/`);
await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));

const post = async (url, init) => {
  const response = await fetch(url, init);
  console.log(
    "REAL push service answered",
    response.status,
    (await response.clone().text()).slice(0, 500),
  );
  return response;
};
const push = await Push.open({
  file: join(await mkdtemp(join(tmpdir(), "real-push-")), "n.json"),
  post,
});
const subscription = await page.evaluate(async (key) => {
  const registration = await navigator.serviceWorker.ready;
  const sub = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: key,
  });
  return sub.toJSON();
}, push.publicKey);
console.log(
  "REAL subscribed at",
  new URL(subscription.endpoint).host,
  new URL(subscription.endpoint).pathname.split("/").slice(0, 3).join("/"),
);
const device = await push.add(subscription, "CI Chrome", {
  needsYou: true,
  ready: true,
  stopped: true,
});

const shown = () =>
  page.evaluate(async () =>
    (await (await navigator.serviceWorker.ready).getNotifications()).map(
      (n) => `${n.title} | ${n.body} | ${n.tag}`,
    ),
  );
const waitFor = async (title) => {
  for (let i = 0; i < 60; i++) {
    const list = await shown();
    if (list.some((n) => n.startsWith(title))) return list;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`"${title}" never showed; shown: ${JSON.stringify(await shown())}`);
};

await push.test(device.id);
console.log("REAL push service accepted the test");
console.log("REAL shown:", JSON.stringify(await waitFor("Notifications work")));

// With the app behind another tab, a task that became ready is told, through the same service.
const other = await context.newPage();
await other.goto("about:blank");
await other.bringToFront();
console.log("REAL app tab is", await page.evaluate(() => document.visibilityState));
push.observe({
  kind: "queue",
  queue: { items: [{ id: "q1", project: "/x/shop", ask: "Add dark mode", status: "editing" }] },
});
push.observe({
  kind: "queue",
  queue: { items: [{ id: "q1", project: "/x/shop", ask: "Add dark mode", status: "ready" }] },
});
console.log("REAL shown:", JSON.stringify(await waitFor("shop · Ready to merge")));
console.log("REAL device after:", JSON.stringify(push.devices()));
await context.close();
