// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it } from "vitest";

const ORIGIN = "https://mac.tail1234.ts.net";
const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

type Handler = (event: FetchEvent) => void;
interface FetchEvent {
  request: { method: string; url: string; mode: string; headers: Headers };
  respondWith: (answer: Promise<Response>) => void;
  answer?: Promise<Response>;
}

let handlers: Record<string, Handler>;
let stores: Map<string, Map<string, Response>>;
let network: (url: string) => Promise<Response>;
let fetched: string[];

/** A response as the network gives it: same origin, so its type is "basic". */
const reply = (body: string, status = 200) => {
  const response = new Response(body, { status });
  Object.defineProperty(response, "type", { value: "basic" });
  return response;
};
const key = (k: string | { url: string }) =>
  new URL(typeof k === "string" ? k : k.url, ORIGIN).href;

beforeEach(() => {
  handlers = {};
  stores = new Map();
  fetched = [];
  network = async (url) => reply(`network ${url}`);
  const cache = (name: string) => {
    const store = stores.get(name) ?? new Map<string, Response>();
    stores.set(name, store);
    return {
      match: async (k: string | { url: string }) => store.get(key(k))?.clone(),
      put: async (k: string | { url: string }, r: Response) => void store.set(key(k), r),
    };
  };
  runInNewContext(source, {
    URL,
    self: {
      location: { origin: ORIGIN },
      addEventListener: (type: string, fn: Handler) => {
        handlers[type] = fn;
      },
      skipWaiting: () => undefined,
      clients: { claim: async () => undefined },
    },
    caches: {
      open: async (name: string) => cache(name),
      delete: async (name: string) => stores.delete(name),
    },
    fetch: (request: { url: string }) => {
      fetched.push(request.url);
      return network(request.url);
    },
  });
});

function visit(path: string, init: { method?: string; mode?: string; headers?: HeadersInit } = {}) {
  const event: FetchEvent = {
    request: {
      method: init.method ?? "GET",
      url: new URL(path, ORIGIN).href,
      mode: init.mode ?? "cors",
      headers: new Headers(init.headers),
    },
    respondWith(answer) {
      event.answer = answer;
    },
  };
  handlers.fetch?.(event);
  return event.answer;
}

const kept = (name: string) => [...(stores.get(name)?.keys() ?? [])];

describe("the offline worker", () => {
  it("never answers for the API, other sites, writes or ranges", () => {
    expect(visit("/api/tasks")).toBeUndefined();
    expect(visit("/api/events?token=secret")).toBeUndefined();
    expect(visit("https://example.com/assets/x.js")).toBeUndefined();
    expect(visit("/assets/index-a.js", { method: "POST" })).toBeUndefined();
    expect(visit("/assets/index-a.js", { headers: { range: "bytes=0-9" } })).toBeUndefined();
    expect(visit("/manifest.webmanifest")).toBeUndefined();
    expect(fetched).toEqual([]);
    expect(stores.size).toBe(0);
  });

  it("opens the newest page when online, and the last one it saw when offline", async () => {
    network = async () => reply("<html>build 1</html>");
    expect(await (await visit("/", { mode: "navigate" }))?.text()).toBe("<html>build 1</html>");
    network = async () => {
      throw new TypeError("Failed to fetch");
    };
    const offline = await visit("/#/needs", { mode: "navigate" });
    expect(await offline?.text()).toBe("<html>build 1</html>");
  });

  it("fails plainly offline before it has seen a page, and keeps no error page", async () => {
    network = async () => reply("Server error", 500);
    expect((await visit("/", { mode: "navigate" }))?.status).toBe(500);
    expect(kept("crosswise-shell")).toEqual([]);
    network = async () => {
      throw new TypeError("Failed to fetch");
    };
    await expect(visit("/", { mode: "navigate" })).rejects.toThrow("Failed to fetch");
  });

  it("keeps built assets, and lets them go when a new build's page arrives", async () => {
    network = async (url) => reply(url.endsWith("/") ? "<html>build 1</html>" : `code ${url}`);
    await visit("/", { mode: "navigate" });
    expect(await (await visit("/assets/index-a.js"))?.text()).toBe(
      `code ${ORIGIN}/assets/index-a.js`,
    );
    await visit("/assets/index-a.js");
    expect(fetched.filter((u) => u.endsWith("index-a.js"))).toHaveLength(1);

    // The same page again keeps them.
    await visit("/", { mode: "navigate" });
    expect(kept("crosswise-assets")).toEqual([`${ORIGIN}/assets/index-a.js`]);

    network = async (url) => reply(url.endsWith("/") ? "<html>build 2</html>" : `code ${url}`);
    await visit("/", { mode: "navigate" });
    expect(kept("crosswise-assets")).toEqual([]);
  });

  it("doesn't keep a missing asset", async () => {
    network = async () => reply("Not found", 404);
    expect((await visit("/assets/gone.js"))?.status).toBe(404);
    expect(kept("crosswise-assets")).toEqual([]);
  });
});
