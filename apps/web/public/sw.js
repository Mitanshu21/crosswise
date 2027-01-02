// Lets Crosswise be installed and open without a connection, and shows its notifications. It
// never touches /api, so tasks, approvals and the access token go straight to the server.
const SHELL = "crosswise-shell";
const ASSETS = "crosswise-assets";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || request.headers.has("range")) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  if (request.mode === "navigate") event.respondWith(page(request));
  else if (url.pathname.startsWith("/assets/")) event.respondWith(asset(request));
});

/** The newest page from the server; without a connection, the last one it sent. */
async function page(request) {
  try {
    const response = await fetch(request);
    if (response.ok && response.type === "basic") await keepShell(response.clone());
    return response;
  } catch (error) {
    const kept = await (await caches.open(SHELL)).match("/");
    if (kept) return kept;
    throw error;
  }
}

/** A new build's page means new asset names, so the old ones are let go. */
async function keepShell(response) {
  const shell = await caches.open(SHELL);
  const before = await shell.match("/");
  const text = await response.clone().text();
  if (before && (await before.text()) === text) return;
  await caches.delete(ASSETS);
  await shell.put("/", response);
}

/** Built assets have a content hash in their name, so a kept copy is never out of date. */
async function asset(request) {
  const cache = await caches.open(ASSETS);
  const kept = await cache.match(request);
  if (kept) return kept;
  const response = await fetch(request);
  if (response.ok && response.type === "basic") await cache.put(request, response.clone());
  return response;
}

/** A notification, unless the app is open in front of the person, where they see it already. */
self.addEventListener("push", (event) => {
  let message;
  try {
    message = event.data?.json();
  } catch {}
  event.waitUntil(notify(message ?? {}));
});

async function notify({ title, body, tag, url }) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  // A test is asked for from the app itself, so it shows even then.
  if (tag !== "test" && windows.some((w) => w.visibilityState === "visible" && w.focused)) return;
  const named = typeof tag === "string" && tag.length > 0;
  await self.registration.showNotification(typeof title === "string" ? title : "Crosswise", {
    body: typeof body === "string" ? body : "",
    icon: "/icon-192.png",
    data: { url: place(url) },
    // A newer notice about the same task replaces the last one, and still makes a sound.
    ...(named ? { tag, renotify: true } : {}),
  });
}

/** Only a place inside the app, so a notification can't send the person anywhere else. */
const place = (url) =>
  typeof url === "string" && url.startsWith("/#/") && url.length < 2048 ? url : "/#/";

/** Opens the task: in the app if it's open, else in a new window. */
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(open(place(event.notification.data?.url)));
});

async function open(url) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const app = windows.find((w) => new URL(w.url).origin === self.location.origin);
  if (!app) return self.clients.openWindow(url);
  app.postMessage({ open: url.slice(1) });
  return app.focus();
}
