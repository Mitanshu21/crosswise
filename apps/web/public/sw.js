// Lets Crosswise be installed and open without a connection. It never touches /api, so tasks,
// approvals and the access token always go straight to the server and are never cached.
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
