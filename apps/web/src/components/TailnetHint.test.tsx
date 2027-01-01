// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TailnetHint } from "./TailnetHint";

const url = "https://mac.tail1234.ts.net/";
const ip = "100.80.1.2";
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const show = (fetchMock: ReturnType<typeof vi.fn>, hostname = ip) => {
  vi.stubGlobal("fetch", fetchMock);
  return act(async () => void render(<TailnetHint url={url} ip={ip} hostname={hostname} />));
};

describe("TailnetHint", () => {
  it("gives the DNS steps in order when the name doesn't open, and checks again", async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch"));
    fetchMock.mockResolvedValue({});
    await show(fetchMock);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`${url}api/health`);
    const steps = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(steps[0]).toContain("Private DNS");
    expect(steps[1]).toContain("secure DNS");
    expect(steps[2]).toContain("Tailscale DNS");
    await act(async () => void fireEvent.click(screen.getByText("Check again")));
    expect(screen.getByText(/normal link works on this device/)).toBeTruthy();
    expect(screen.queryByRole("listitem")).toBeNull();
    fireEvent.click(screen.getByText("Hide"));
    expect(screen.queryByLabelText("Tailscale link")).toBeNull();
  });

  it("checks nothing and shows nothing on any other address", async () => {
    const fetchMock = vi.fn();
    await show(fetchMock, "mac.tail1234.ts.net");
    await show(fetchMock, "localhost");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Tailscale link")).toBeNull();
  });
});
