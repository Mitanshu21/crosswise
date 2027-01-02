// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandRulesPanel } from "./CommandRulesPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("CommandRulesPanel", () => {
  it("lists the allowed commands and removes one", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "DELETE"
        ? json({ ok: true })
        : json([
            { id: "r1", tool: "run_command", cwd: "/app", command: "pnpm test", createdAt: 1 },
          ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<CommandRulesPanel projects={["/app"]} />);
    expect(await screen.findByRole("list")).toBeTruthy();
    expect(within(screen.getByRole("list")).getByText("pnpm test")).toBeTruthy();
    expect(screen.getByText("Runs to the end in /app")).toBeTruthy();
    // It says which commands never ask, and which always do.
    expect(
      screen.getByText(/These never ask: ones that only read inside the project/),
    ).toBeTruthy();
    expect(screen.getByText(/always ask\./)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop allowing pnpm test" }));
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/command-rules/r1",
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByText(/None allowed yet/)).toBeTruthy();
  });

  it("loads the list again each time the panel opens", async () => {
    const fetchMock = vi.fn(async () => json([]));
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<CommandRulesPanel projects={["/app"]} active />);
    await screen.findByText(/None allowed yet/);
    rerender(<CommandRulesPanel projects={["/app"]} active={false} />);
    rerender(<CommandRulesPanel projects={["/app"]} active />);
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps a rule and says so when removing it fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === "DELETE"
          ? json({ error: "No such rule" }, 404)
          : json([{ id: "r1", cwd: "/app", command: "pnpm test", createdAt: 1 }]),
      ),
    );
    render(<CommandRulesPanel projects={["/app"]} />);
    await screen.findByRole("list");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop allowing pnpm test" }));
    });
    expect(screen.getByRole("alert").textContent).toBe("No such rule");
    expect(within(screen.getByRole("list")).getByText("pnpm test")).toBeTruthy();
  });
});
