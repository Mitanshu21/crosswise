// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it } from "vitest";

const ORIGIN = "https://mac.tail1234.ts.net";
const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

// biome-ignore lint/suspicious/noExplicitAny: each event kind has its own shape here.
type Handler = (event: any) => void;
interface FetchEvent {
  request: { method: string; url: string; mode: string; headers: Headers };
  respondWith: (answer: Promise<Response>) => void;
  answer?: Promise<Response>;
}

let handlers: Record<string, Handler>;
let stores: Map<string, Map<string, Response>>;
let network: (url: string) => Promise<Response>;
let fetched: string[];
interface Window {
  url: string;
  visibilityState: string;
  focused: boolean;
  messages: unknown[];
  postMessage: (message: unknown) => void;
  focus: () => Promise<unknown>;
}
let windows: Window[];
let shown: Array<{ title: string; options: Record<string, unknown> }>;
let opened: string[];
const window = (url: string, visibilityState = "visible", focused = true): Window => {
  const w: Window = {
    url,
    visibilityState,
    focused,
    messages: [],
    postMessage: (message) => void w.messages.push(message),
    focus: async () => w,
  };
  return w;
};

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
  windows = [];
  shown = [];
  opened = [];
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
      clients: {
        claim: async () => undefined,
        matchAll: async () => windows,
        openWindow: async (url: string) => void opened.push(url),
      },
      registration: {
        showNotification: async (title: string, options: Record<string, unknown>) =>
          void shown.push({ title, options }),
      },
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

/** Runs an event the way the browser does, waiting for what it asked to be waited on. */
async function dispatch(type: string, event: Record<string, unknown>) {
  let done: Promise<unknown> = Promise.resolve();
  handlers[type]?.({ ...event, waitUntil: (p: Promise<unknown>) => (done = p) });
  await done;
}
const push = (data: unknown) =>
  dispatch("push", {
    data: {
      json: () => (typeof data === "string" ? JSON.parse(data) : data),
    },
  });

describe("notifications", () => {
  const message = {
    title: "shop · Ready to merge",
    body: "Add dark mode",
    tag: "q1",
    url: "/#/p/%2Fhome%2Fshop/tasks/q1",
  };

  it("shows one with its task's place, replacing the last about the same task", async () => {
    windows = [window(`${ORIGIN}/`, "hidden", false)];
    await push(message);
    expect(shown).toEqual([
      {
        title: "shop · Ready to merge",
        options: {
          body: "Add dark mode",
          icon: "/icon-192.png",
          data: { url: "/#/p/%2Fhome%2Fshop/tasks/q1" },
          tag: "q1",
          renotify: true,
        },
      },
    ]);
  });

  it("stays quiet while the app is open in front, except for a test", async () => {
    windows = [window(`${ORIGIN}/`)];
    await push(message);
    expect(shown).toEqual([]);
    await push({ ...message, tag: "test" });
    expect(shown.map((s) => s.options.tag)).toEqual(["test"]);
  });

  it("never sends the person outside the app, and copes with a message it can't read", async () => {
    for (const url of ["https://evil.example/", "//evil.example/", "javascript:alert(1)", 5]) {
      await push({ ...message, url });
    }
    await push("not json{");
    expect(shown.map((s) => (s.options.data as { url: string }).url)).toEqual(Array(5).fill("/#/"));
    expect(shown.at(-1)).toMatchObject({ title: "Crosswise", options: { body: "" } });
    expect(shown.at(-1)?.options.tag).toBeUndefined();
  });

  it("opens the task in the app when it's open, or in a new window", async () => {
    let closed = 0;
    const tap = () =>
      dispatch("notificationclick", {
        notification: { data: { url: message.url }, close: () => closed++ },
      });
    await tap();
    expect(opened).toEqual([message.url]);
    const app = window(`${ORIGIN}/#/needs`, "hidden", false);
    windows = [window("https://other.example/"), app];
    await tap();
    expect(app.messages).toEqual([{ open: "#/p/%2Fhome%2Fshop/tasks/q1" }]);
    expect(opened).toHaveLength(1);
    expect(closed).toBe(2);
  });
});
