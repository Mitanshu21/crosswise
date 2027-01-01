// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProcessView } from "../api";
import { StoreContext } from "../hooks";
import { createStore } from "../store";
import { PreviewView } from "./PreviewView";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const proc = (id: string, ports: number[], command = `cmd ${id}`): ProcessView => ({
  id,
  command,
  cwd: "/app",
  status: "running",
  exitCode: null,
  signal: null,
  startedAt: 1,
  ports,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function show(processes: ProcessView[]) {
  const store = createStore();
  store.dispatch({ type: "snapshot", tasks: [], approvals: [], processes });
  render(
    <StoreContext.Provider value={store}>
      <PreviewView origin="http://localhost:8788" />
    </StoreContext.Provider>,
  );
  return store;
}

describe("PreviewView", () => {
  it("says so when no dev server runs", () => {
    show([proc("p1", [])]);
    expect(screen.getByText("No dev server running")).toBeTruthy();
  });

  it("picks the first dev server and frames the preview port with its pass", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      json({ port: JSON.parse(String(init?.body)).port, ticket: "t 1" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    show([proc("p1", [5173], "pnpm dev")]);
    const frame = (await screen.findByTitle("Preview")) as HTMLIFrameElement;
    expect(frame.src).toBe("http://localhost:8788/?crosswise_ticket=t%201");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-top-navigation");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/preview",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ port: 5173 }) }),
    );
    expect(screen.getByText("localhost:5173 · pnpm dev")).toBeTruthy();
  });

  it("switches between dev servers, sizes the frame like a phone, and shows errors", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const { port } = JSON.parse(String(init?.body));
      return port === 3000
        ? json({ error: "No running command serves port 3000" }, 400)
        : json({ port });
    });
    vi.stubGlobal("fetch", fetchMock);
    show([proc("p1", [5173]), proc("p2", [3000])]);
    const frame = (await screen.findByTitle("Preview")) as HTMLIFrameElement;
    expect(frame.src).toBe("http://localhost:8788/");
    fireEvent.click(screen.getByRole("button", { name: "Phone size" }));
    expect(screen.getByTitle("Preview").className).toContain("w-[390px]");
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Dev server"), { target: { value: "3000" } });
    });
    expect(screen.getByRole("alert").textContent).toContain("No running command serves port 3000");
  });

  it("moves to another dev server when the shown one stops", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => json(JSON.parse(String(init?.body)))),
    );
    const store = show([proc("p1", [5173]), proc("p2", [3000])]);
    await screen.findByTitle("Preview");
    act(() => store.dispatch({ type: "processes", processes: [proc("p2", [3000])] }));
    expect(screen.getByText("localhost:3000 · cmd p2")).toBeTruthy();
  });

  it("asks for a fresh pass on Reload, and says when a new tab is blocked", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ port: 5173, ticket: `t${++n}` })),
    );
    vi.stubGlobal(
      "open",
      vi.fn(() => null),
    );
    show([proc("p1", [5173])]);
    expect(((await screen.findByTitle("Preview")) as HTMLIFrameElement).src).toContain("t1");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    });
    expect((screen.getByTitle("Preview") as HTMLIFrameElement).src).toContain("t2");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open in a tab" }));
    });
    expect(screen.getByRole("alert").textContent).toContain("blocked the new tab");
  });

  it("leaves out Crosswise's own ports, and shows another server without a pass", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => json(JSON.parse(String(init?.body)))),
    );
    const store = createStore();
    store.dispatch({
      type: "snapshot",
      tasks: [],
      approvals: [],
      processes: [proc("p1", [8787, 5173]), proc("p2", [3000])],
    });
    render(
      <StoreContext.Provider value={store}>
        <PreviewView origin="http://localhost:8788" reserved={[8787, 8788]} />
      </StoreContext.Provider>,
    );
    const first = await screen.findByTitle("Preview");
    const options = [...(screen.getByLabelText("Dev server") as HTMLSelectElement).options];
    expect(options.map((o) => o.value)).toEqual(["5173", "3000"]);
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Dev server"), { target: { value: "3000" } });
    });
    // Same address with no pass, but a new frame, so it shows the other server.
    expect(screen.getByTitle("Preview")).not.toBe(first);
  });
});
