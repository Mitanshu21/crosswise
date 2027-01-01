// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProcessView } from "../api";
import { StoreContext } from "../hooks";
import { createStore } from "../store";
import type { QueueView } from "../types";
import { TerminalView } from "./TerminalView";

const shown: string[] = [];
const loadFails = { now: false };
vi.mock("./XTerm", () => ({
  default: ({ processId }: { processId: string }) => {
    if (loadFails.now) throw new Error("chunk failed to load");
    shown.push(processId);
    return <div data-testid="xterm">{processId}</div>;
  },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  shown.length = 0;
  loadFails.now = false;
});

const proc = (id: string, over: Partial<ProcessView> = {}): ProcessView => ({
  id,
  command: `cmd ${id}`,
  cwd: "/work/app",
  status: "exited",
  exitCode: 0,
  signal: null,
  startedAt: 1,
  ports: [],
  ...over,
});

function show(processes: ProcessView[], onOpenTask = () => {}) {
  const store = createStore();
  store.dispatch({ type: "snapshot", tasks: [], approvals: [], processes });
  render(
    <StoreContext.Provider value={store}>
      <TerminalView onOpenTask={onOpenTask} />
    </StoreContext.Provider>,
  );
  return store;
}

describe("TerminalView", () => {
  it("says so when no command has run", () => {
    show([]);
    expect(screen.getByText("No commands yet")).toBeTruthy();
  });

  it("opens the first command, switches on a click, and labels each outcome", async () => {
    show([
      proc("p3", { status: "running", exitCode: null }),
      proc("p2", { exitCode: 2 }),
      proc("p1", { signal: "SIGTERM", exitCode: null }),
    ]);
    expect((await screen.findByTestId("xterm")).textContent).toBe("p3");
    expect(screen.getByText("Running · app")).toBeTruthy();
    expect(screen.getByText("Failed (2) · app")).toBeTruthy();
    expect(screen.getByText("Stopped (SIGTERM) · app")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /cmd p2/ }));
    expect((await screen.findByTestId("xterm")).textContent).toBe("p2");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("names the queued task that ran a command instead of its folder's id", async () => {
    const opened = vi.fn();
    const store = show([proc("p1", { cwd: "/work/trees/2c07cd85", taskId: "q1" })], opened);
    act(() =>
      store.dispatch({
        type: "queue",
        queue: { items: [{ id: "q1", ask: "Add subtract\nwith a test" }] } as unknown as QueueView,
      }),
    );
    expect(screen.getByText("Done · Add subtract")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add subtract" }));
    expect(opened).toHaveBeenCalledWith("q1");
  });

  it("stops a running command and shows an error when that fails", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Not running" }), { status: 400 }),
      );
    vi.stubGlobal("fetch", fetchMock);
    show([proc("p1", { status: "running", exitCode: null })]);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/processes/p1/stop",
      expect.objectContaining({ method: "POST" }),
    );
    expect(screen.getByRole("alert").textContent).toContain("Not running");
  });

  it("clears a stop error when another command is picked", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "Not running" }), { status: 400 })),
    );
    show([proc("p2", { status: "running", exitCode: null }), proc("p1")]);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    });
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /cmd p1/ }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("links to the task that ran the command", async () => {
    const onOpenTask = vi.fn();
    const store = createStore();
    store.dispatch({
      type: "snapshot",
      tasks: [
        {
          id: "t1",
          ask: "Run the tests",
          status: "working",
          createdAt: 1,
          updatedAt: 1,
          doer: "anthropic",
          checker: "openai",
        } as never,
      ],
      approvals: [],
      processes: [proc("p1", { taskId: "t1" })],
    });
    render(
      <StoreContext.Provider value={store}>
        <TerminalView onOpenTask={onOpenTask} />
      </StoreContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Run the tests" }));
    expect(onOpenTask).toHaveBeenCalledWith("t1");
  });

  it("falls back to a plain message when the terminal can't load", async () => {
    loadFails.now = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    show([proc("p1")]);
    expect(await screen.findByText(/terminal couldn't load/)).toBeTruthy();
  });

  it("stays on the command shown when a new one starts above it", async () => {
    const store = show([proc("p1", { status: "running", exitCode: null })]);
    expect((await screen.findByTestId("xterm")).textContent).toBe("p1");
    act(() =>
      store.dispatch({
        type: "processes",
        processes: [
          proc("p2", { status: "running", exitCode: null }),
          proc("p1", { status: "running", exitCode: null }),
        ],
      }),
    );
    expect(screen.getByTestId("xterm").textContent).toBe("p1");
    // When the shown one is gone, it moves to the first.
    act(() => store.dispatch({ type: "processes", processes: [proc("p2")] }));
    expect((await screen.findByTestId("xterm")).textContent).toBe("p2");
  });

  it("follows the list as the server sends it", async () => {
    const store = show([proc("p1")]);
    act(() => store.dispatch({ type: "processes", processes: [proc("p2"), proc("p1")] }));
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });
});
