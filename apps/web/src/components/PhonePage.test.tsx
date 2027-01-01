// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { encode } from "uqr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveToken } from "../api";
import type { PhoneStatus } from "../types";
import { PhonePage } from "./PhonePage";

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const ready: PhoneStatus = {
  checks: [
    { step: "tailscale", ok: true },
    { step: "shared", ok: true },
    { step: "serve", ok: true, port: 443 },
    { step: "token", ok: true },
  ],
  name: "mac.tail1234.ts.net",
  url: "https://mac.tail1234.ts.net/",
  fallback: "http://100.101.102.103:8787/",
  phones: [{ name: "pixel-7", os: "android", online: true }],
};

async function open(status: PhoneStatus | Error) {
  const fetchMock = vi.fn(async () =>
    status instanceof Error ? reply({ error: status.message }, 500) : reply(status),
  );
  vi.stubGlobal("fetch", fetchMock);
  render(<PhonePage />);
  await act(async () => {});
  return fetchMock;
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("PhonePage", () => {
  it("says what to do for each step that fails, with the command to copy", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await open({
      checks: [
        { step: "tailscale", ok: true },
        { step: "shared", ok: false },
        { step: "serve", ok: false, problem: "off", port: 443 },
        { step: "token", ok: false },
      ],
      name: "mac.tail1234.ts.net",
      phones: [],
    });
    expect(screen.getByText("Tailscale is on, as mac.tail1234.ts.net")).toBeTruthy();
    expect(screen.getByText("Share Crosswise with your devices")).toBeTruthy();
    expect(screen.getByText("pnpm start --phone")).toBeTruthy();
    expect(screen.getByText("Put Tailscale on your phone")).toBeTruthy();
    // Nothing to open or scan until it's shared.
    expect(screen.queryByRole("button", { name: "Show QR code" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
    });
    expect(writeText).toHaveBeenCalledWith("pnpm start --phone");
    expect(screen.getByRole("button", { name: "Copy command" }).textContent).toBe("Copied");
  });

  it("gives another port when Serve already shares this one for something else", async () => {
    await open({
      checks: [
        { step: "tailscale", ok: true },
        { step: "shared", ok: true },
        { step: "serve", ok: false, problem: "other", port: 443 },
        { step: "token", ok: true },
      ],
      phones: [],
    });
    expect(screen.getByText("CROSSWISE_TAILSCALE_PORT=444 pnpm start --phone")).toBeTruthy();
  });

  it("says to install or sign in to Tailscale first, and holds the next step back", async () => {
    await open({
      checks: [
        { step: "tailscale", ok: false, problem: "missing" },
        { step: "shared", ok: false },
        { step: "serve", ok: false, problem: "off", port: 443 },
        { step: "token", ok: false },
      ],
      phones: [],
    });
    expect(screen.getByText("Install Tailscale on this computer")).toBeTruthy();
    expect(screen.getByText(/tailscale\.com\/download/)).toBeTruthy();
    expect(screen.queryByText("pnpm start --phone")).toBeNull();
  });

  it("shows the link and a QR code that signs the phone in", async () => {
    saveToken("s3cret-token", "localhost");
    await open(ready);
    expect(screen.queryByText("Open Tailscale on pixel-7 and connect.")).toBeNull();
    expect(screen.getByText("pixel-7 is on Tailscale")).toBeTruthy();
    expect(screen.getByRole("link", { name: "https://mac.tail1234.ts.net/" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show QR code" }));
    const qr = screen.getByRole("img", { name: "QR code for your phone" });
    expect(qr.querySelector("path")?.getAttribute("d")).toMatch(/^M\d+ \d+h1v1h-1z/);
    expect(screen.getByText(/It carries your access token/)).toBeTruthy();
    expect(screen.getByText("Add it to your home screen")).toBeTruthy();
    expect(screen.getByText("http://100.101.102.103:8787/")).toBeTruthy();
  });

  it("draws exactly the link with the token after #, which is never sent to a server", async () => {
    saveToken("s3cret-token", "localhost");
    await open(ready);
    fireEvent.click(screen.getByRole("button", { name: "Show QR code" }));
    const drawn = screen
      .getByRole("img", { name: "QR code for your phone" })
      .querySelector("path")
      ?.getAttribute("d");
    const { data } = encode("https://mac.tail1234.ts.net/#token=s3cret-token", {
      ecc: "M",
      border: 2,
    });
    const expected = data
      .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : "")))
      .join("");
    expect(drawn).toBe(expected);
  });

  it("says when it can't check, and checks again on a press", async () => {
    const fetchMock = await open(new Error("Tailscale didn't answer"));
    expect(screen.getByRole("alert").textContent).toContain("Tailscale didn't answer");
    fetchMock.mockImplementation(async () => reply(ready));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Show QR code" })).toBeTruthy();
  });

  it("checks on opening and on coming back, and watches only while a step waits on you", async () => {
    vi.useFakeTimers();
    const fetchMock = await open(ready);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Everything passes, so nothing to watch for.
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("while the phone isn't on Tailscale yet, looks every few seconds for two minutes", async () => {
    vi.useFakeTimers();
    const offline = {
      ...ready,
      phones: [{ name: "pixel-7", os: "android" as const, online: false }],
    };
    const fetchMock = await open(offline);
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(3 * 60_000);
    });
    const after = fetchMock.mock.calls.length;
    expect(after).toBeLessThanOrEqual(2 + 30);
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(fetchMock.mock.calls.length).toBe(after);
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    expect(fetchMock.mock.calls.length).toBe(after + 2);
  });

  it("turns phone access on with a press, keeps the new token, and checks once it's back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const off: PhoneStatus = {
      ...ready,
      checks: [
        { step: "tailscale", ok: true },
        { step: "shared", ok: false },
        { step: "serve", ok: false, problem: "off", port: 443 },
        { step: "token", ok: false },
      ],
      access: { button: true },
    };
    let back = false;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        calls.push(`${init.method ?? "GET"} ${url}`);
        if (url === "/api/phone/access") return reply({ restarting: true, token: "t0ken" }, 202);
        if (url === "/api/health")
          return back ? reply({ ok: true }) : Promise.reject(new Error("down"));
        return reply(back ? { ...ready, access: { button: true } } : off);
      }),
    );
    render(<PhonePage />);
    await act(async () => {});
    expect(screen.queryByText("pnpm start --phone")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Turn on phone access" }));
    expect(screen.getByText(/Crosswise restarts to do this/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn on and restart" }));
    await act(async () => {});
    expect(screen.getByRole("status").textContent).toBe(
      "Restarting Crosswise to turn on phone access…",
    );
    expect(localStorage.getItem("crosswise.token")).toBe("t0ken");
    back = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(calls).toContain("POST /api/phone/access");
    expect(screen.getByText("Crosswise is shared with your devices")).toBeTruthy();
    // Turning it off asks first, and says what it costs.
    fireEvent.click(screen.getByRole("button", { name: "Turn off phone access" }));
    expect(screen.getByText(/lose access until you turn it on again/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turn off and restart" })).toBeTruthy();
  });

  it("shows why turning it on failed, with Tailscale's link and a free port to use", async () => {
    await open({
      ...ready,
      checks: [
        { step: "tailscale", ok: true },
        { step: "shared", ok: false },
        { step: "serve", ok: false, problem: "off", port: 443 },
        { step: "token", ok: true },
      ],
      access: {
        button: true,
        error:
          "tailscale serve failed:\nServe is not enabled on your tailnet.\nTo enable, visit: https://login.tailscale.com/f/serve?node=abc",
        port: 444,
      },
    });
    expect(screen.getByRole("alert").textContent).toContain("Couldn't turn on phone access.");
    expect(
      screen.getByRole("link", { name: "https://login.tailscale.com/f/serve?node=abc" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Use port 444 instead" })).toBeTruthy();
  });
});
