// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, onTailnetAddress, previewOrigin, saveToken, takeTokenFromLink } from "./api";
import { createStore } from "./store";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static readonly CLOSED = 2;
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly listeners = new Map<string, (e: MessageEvent) => void>();
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.listeners.set(type, fn);
  }
  emit(type: string, data: unknown) {
    this.listeners.get(type)?.(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
  close() {
    this.closed = true;
  }
}

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the token", () => {
  it("is kept for the tab only on a Tailscale address", () => {
    sessionStorage.clear();
    saveToken(" a ", "mac.tail1234.ts.net");
    expect([localStorage.length, sessionStorage.length]).toEqual([1, 0]);
    localStorage.clear();
    saveToken("a", "100.101.102.103");
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 1]);
    sessionStorage.clear();
  });

  it("knows Tailscale's address range from others", () => {
    for (const ip of ["100.64.0.1", "100.99.1.1", "100.127.255.254"])
      expect(onTailnetAddress(ip)).toBe(true);
    for (const ip of ["100.63.0.1", "100.128.0.1", "127.0.0.1", "100.80.1.1.evil.example"])
      expect(onTailnetAddress(ip)).toBe(false);
  });
});

describe("a link from the phone guide's QR code", () => {
  it("keeps the token and takes it out of the address", () => {
    localStorage.clear();
    history.replaceState(null, "", "/#token=s3cret-token");
    takeTokenFromLink();
    expect(localStorage.getItem("crosswise.token")).toBe("s3cret-token");
    expect(location.hash).toBe("#/");
  });

  it("leaves a normal address and odd text alone", () => {
    localStorage.clear();
    for (const hash of ["#/chats", "#token=", "#token=a!b", "#tokens=x"]) {
      history.replaceState(null, "", `/${hash}`);
      takeTokenFromLink();
      expect(location.hash).toBe(hash);
    }
    expect(localStorage.getItem("crosswise.token")).toBeNull();
  });
});

describe("connect", () => {
  it("feeds stream events into the store", () => {
    const store = createStore();
    const stop = connect(store);
    const es = FakeEventSource.instances[0];
    es?.onopen?.();
    es?.emit("snapshot", { tasks: [], approvals: [] });
    es?.emit("approvals", { kind: "approvals", approvals: [] });
    expect(store.getState().connected).toBe(true);
    expect(es?.url).toBe("/api/events");
    stop();
  });

  it("keeps the process list from the snapshot and its updates", () => {
    const store = createStore();
    const stop = connect(store);
    const es = FakeEventSource.instances[0];
    const p = { id: "p1", command: "pnpm test", cwd: "/a", status: "running" };
    es?.emit("snapshot", { tasks: [], approvals: [], processes: [p] });
    expect(store.getState().processes).toEqual([p]);
    es?.emit("processes", { kind: "processes", processes: [] });
    expect(store.getState().processes).toEqual([]);
    es?.emit("snapshot", { tasks: [], approvals: [] });
    expect(store.getState().processes).toEqual([]);
    stop();
  });

  it("keeps the project list from the snapshot and its updates", () => {
    const store = createStore();
    const stop = connect(store);
    const es = FakeEventSource.instances[0];
    const shop = { folder: "/h/shop", name: "shop", source: "app", addedAt: 1 };
    es?.emit("snapshot", { tasks: [], approvals: [], projects: [shop] });
    expect(store.getState().projects).toEqual([shop]);
    es?.emit("projects", { kind: "projects", projects: [] });
    expect(store.getState().projects).toEqual([]);
    // A server without projects leaves the list as it was.
    es?.emit("projects", { kind: "projects", projects: [shop] });
    es?.emit("snapshot", { tasks: [], approvals: [] });
    expect(store.getState().projects).toEqual([shop]);
    stop();
  });

  it("reconnects with backoff after the browser gives up", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 502 })),
    );
    const store = createStore();
    const stop = connect(store);
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("no stream");
    first.readyState = FakeEventSource.CLOSED;
    first.onerror?.();
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(store.getState().connected).toBe(false);
    stop();
  });

  it("asks for the token when the server answers 401, and sends a saved token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 401 })),
    );
    const store = createStore();
    const stop = connect(store);
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("no stream");
    first.readyState = FakeEventSource.CLOSED;
    first.onerror?.();
    await vi.advanceTimersByTimeAsync(5000);
    expect(store.getState().authRequired).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(1);
    stop();

    localStorage.setItem("crosswise.token", "abc");
    const stopSecond = connect(createStore());
    expect(FakeEventSource.instances[1]?.url).toBe("/api/events?token=abc");
    stopSecond();
  });

  it("stops retrying when the server refuses this host or origin", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 403 })),
    );
    const store = createStore();
    const stop = connect(store);
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("no stream");
    first.readyState = FakeEventSource.CLOSED;
    first.onerror?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.getState().forbidden).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(1);
    stop();
  });

  it("stops for good when closed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 502 })),
    );
    const stop = connect(createStore());
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("no stream");
    first.readyState = FakeEventSource.CLOSED;
    first.onerror?.();
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(first.closed).toBe(true);
  });

  it("finds the preview through Tailscale on a tailnet name, and on its own port elsewhere", () => {
    const preview = {
      port: 8788,
      reserved: [],
      tailnet: { hosts: ["mac.tail1.ts.net"], port: 8443 },
    };
    expect(previewOrigin(preview, { protocol: "https:", hostname: "mac.tail1.ts.net" })).toBe(
      "https://mac.tail1.ts.net:8443",
    );
    expect(previewOrigin(preview, { protocol: "http:", hostname: "127.0.0.1" })).toBe(
      "http://127.0.0.1:8788",
    );
    expect(
      previewOrigin({ port: 8788, reserved: [] }, { protocol: "http:", hostname: "[::1]" }),
    ).toBe("http://[::1]:8788");
  });
});
