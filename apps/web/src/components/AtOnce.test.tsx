// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreContext } from "../hooks";
import { createStore } from "../store";
import type { QueueView } from "../types";
import { AtOnce } from "./AtOnce";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const queue = (atOnce: number): QueueView => ({
  items: [],
  settings: {},
  paused: false,
  runTokens: 0,
  projects: ["/app"],
  doers: ["anthropic"],
  limits: { taskTokens: 1, runTokens: 1 },
  atOnce,
  maxAtOnce: 5,
});

function setup(reply: () => Response) {
  const store = createStore();
  store.dispatch({ type: "queue", queue: queue(3) });
  const fetch = vi.fn(async () => reply());
  vi.stubGlobal("fetch", fetch);
  render(
    <StoreContext.Provider value={store}>
      <AtOnce />
    </StoreContext.Provider>,
  );
  return { store, fetch };
}

describe("AtOnce", () => {
  it("shows the number chosen and saves a new one", async () => {
    const { store, fetch } = setup(() => new Response(JSON.stringify({ atOnce: 5 })));
    const five = screen.getByRole("radio", { name: "5" });
    expect(screen.getByRole("radio", { name: "3" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getAllByRole("radio")).toHaveLength(5);
    await act(async () => fireEvent.click(five));
    expect(fetch).toHaveBeenCalledWith(
      "/api/queue/at-once",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ count: 5 }) }),
    );
    // The queue's own update, from the stream, is what keeps it.
    act(() => store.dispatch({ type: "queue", queue: queue(5) }));
    expect(five.getAttribute("aria-checked")).toBe("true");
  });

  it("says so when it can't save", async () => {
    setup(
      () =>
        new Response(JSON.stringify({ error: "Pick from 1 to 5 tasks at once" }), { status: 400 }),
    );
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "1" })));
    expect(screen.getByRole("alert").textContent).toBe("Pick from 1 to 5 tasks at once");
    expect(screen.getByRole("radio", { name: "3" }).getAttribute("aria-checked")).toBe("true");
  });
});
