// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceId, deviceName } from "../notify";
import { NotificationsPanel } from "./NotificationsPanel";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/this-device";
const all = { needsYou: true, ready: true, stopped: true };
let permission: NotificationPermission;
let subscribed: boolean;
let devices: Array<Record<string, unknown>>;
let calls: Array<{ url: string; method: string; body?: unknown }>;

const subscription = () => ({
  endpoint: ENDPOINT,
  options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
  toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: "p", auth: "a" } }),
  unsubscribe: async () => {
    subscribed = false;
    return true;
  },
});

beforeEach(async () => {
  permission = "default";
  subscribed = false;
  devices = [];
  calls = [];
  const thisId = await deviceId(ENDPOINT);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal(
    "Notification",
    // biome-ignore lint/complexity/noStaticOnlyClass: it stands in for the browser's own class.
    class {
      static get permission() {
        return permission;
      }
      static async requestPermission() {
        permission = "granted";
        return permission;
      }
    },
  );
  const registration = {
    pushManager: {
      getSubscription: async () => (subscribed ? subscription() : null),
      subscribe: async () => {
        subscribed = true;
        return subscription();
      },
    },
  };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: async () => registration, ready: Promise.resolve(registration) },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ url, method, ...(body ? { body } : {}) });
      if (method === "PUT") {
        const device = { id: thisId, name: body.name, kinds: body.kinds, addedAt: 1 };
        devices = [...devices.filter((d) => d.id !== thisId), device];
        return json(device);
      }
      if (method === "DELETE") {
        devices = devices.filter((d) => !url.endsWith(`/${d.id}`));
        return json({ ok: true });
      }
      if (method === "POST") return json({ error: "The push service answered 403" }, 502);
      return json({ key: "AQID", devices });
    }),
  );
});

/** Lets the panel's loading finish inside act, as it awaits the browser's crypto too. */
const loaded = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("NotificationsPanel", () => {
  it("turns on for this device, changes what it hears, and turns off", async () => {
    render(<NotificationsPanel />);
    await loaded();
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Turn on for this device" }));
    });
    const put = calls.find((c) => c.method === "PUT");
    expect(put?.body).toEqual({
      subscription: { endpoint: ENDPOINT, keys: { p256dh: "p", auth: "a" } },
      name: expect.any(String),
      kinds: all,
    });
    const ready = await screen.findByRole("checkbox", { name: /Ready/ });
    expect((ready as HTMLInputElement).checked).toBe(true);
    await act(async () => {
      fireEvent.click(ready);
    });
    expect(calls.filter((c) => c.method === "PUT").at(-1)?.body).toMatchObject({
      kinds: { ...all, ready: false },
    });
    expect(
      ((await screen.findByRole("checkbox", { name: /Ready/ })) as HTMLInputElement).checked,
    ).toBe(false);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send a test" }));
    });
    expect((await screen.findByRole("alert")).textContent).toBe("The push service answered 403");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Turn off for this device" }));
    });
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
    expect(subscribed).toBe(false);
    expect(await screen.findByRole("button", { name: "Turn on for this device" })).toBeTruthy();
  });

  it("lists other devices, and removes one", async () => {
    devices = [
      { id: "other", name: "Chrome on Mac", kinds: all, addedAt: Date.now(), lastError: "Gone" },
    ];
    render(<NotificationsPanel />);
    expect(await screen.findByText("Chrome on Mac")).toBeTruthy();
    expect(screen.getByText("The last one couldn't be sent. Gone")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove Chrome on Mac" }));
    });
    expect(calls.at(-2)).toMatchObject({ url: "/api/push/devices/other", method: "DELETE" });
    expect(screen.queryByText("Chrome on Mac")).toBeNull();
  });

  it("says what to do where it can't work", async () => {
    vi.stubGlobal("isSecureContext", false);
    const { unmount } = render(<NotificationsPanel />);
    expect(await screen.findByText(/need the https link/)).toBeTruthy();
    unmount();
    vi.stubGlobal("isSecureContext", true);
    permission = "denied";
    render(<NotificationsPanel />);
    expect(await screen.findByText(/blocked for Crosswise in this browser/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Turn on for this device" })).toBeNull();
  });

  it("shows the device again as off when Crosswise no longer has it", async () => {
    subscribed = true;
    permission = "granted";
    render(<NotificationsPanel />);
    expect(await screen.findByRole("button", { name: "Turn on for this device" })).toBeTruthy();
  });
});

describe("deviceName", () => {
  it("names the browser and system", () => {
    const cases: Array<[string, string]> = [
      [
        "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36",
        "Chrome on Android",
      ],
      [
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15",
        "Safari on Mac",
      ],
      [
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Version/18.2 Mobile/15E148 Safari/604.1",
        "Safari on iPhone",
      ],
      [
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0 Safari/537.36 Edg/131.0",
        "Edge on Windows",
      ],
      [
        "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
        "Firefox on Linux",
      ],
      [
        "Mozilla/5.0 (Linux; Android 14) SamsungBrowser/27.0 Chrome/125.0",
        "Samsung Internet on Android",
      ],
      ["curl/8", "A browser"],
    ];
    for (const [agent, name] of cases) expect(deviceName(agent)).toBe(name);
  });
});
