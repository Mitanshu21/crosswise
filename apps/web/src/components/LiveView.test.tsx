// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { api } from "../api";
import { StoreContext } from "../hooks";
import type { OfficeSceneProps } from "../scene/OfficeScene";
import { createStore } from "../store";
import type { AgentEvent, TaskView, Vendor } from "../types";
import { LiveView, resetWebGLCheck } from "./LiveView";

const scenes: OfficeSceneProps[] = [];
const sceneFails = { now: false };
vi.mock("../scene/OfficeScene", () => ({
  default: (props: OfficeSceneProps) => {
    if (sceneFails.now) throw new Error("chunk failed to load");
    scenes.push(props);
    return <div data-testid="scene" />;
  },
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetWebGLCheck();
  scenes.length = 0;
  sceneFails.now = false;
  location.hash = "";
});

const task = (id: string, ask: string, createdAt: number): TaskView => ({
  id,
  ask,
  status: "working",
  doer: "anthropic",
  reviewer: "openai",
  verdicts: [],
  usage: { inputTokens: 0, outputTokens: 0 },
  createdAt,
  updatedAt: createdAt,
});

function storeWithAgents() {
  const store = createStore();
  store.dispatch({
    type: "snapshot",
    tasks: [task("t2", "Draft the release notes", 2), task("t1", "Summarize my open PRs", 1)],
    approvals: [],
  });
  const events: AgentEvent[] = [
    {
      type: "agent.state",
      taskId: "t1",
      agentId: "t1:doer",
      vendor: "anthropic",
      model: "m",
      at: 1,
      state: "tool",
      label: "Reading pull requests",
    },
    {
      type: "agent.started",
      taskId: "t1",
      agentId: "t1:reviewer",
      vendor: "openai",
      model: "m",
      at: 2,
      role: "reviewer",
    },
    {
      type: "agent.state",
      taskId: "t1",
      agentId: "t1:reviewer",
      vendor: "openai",
      model: "m",
      at: 3,
      state: "waiting",
      label: "Waiting for revision",
    },
    {
      type: "agent.state",
      taskId: "t2",
      agentId: "t2:doer",
      vendor: "openai",
      model: "m",
      at: 4,
      state: "thinking",
      label: "Writing",
    },
  ];
  for (const event of events) store.dispatch({ type: "agent", event });
  return store;
}

function renderLive(store = storeWithAgents(), onOpenTask = vi.fn(), models?: Vendor[]) {
  render(
    <StoreContext.Provider value={store}>
      <LiveView onOpenTask={onOpenTask} models={models} />
    </StoreContext.Provider>,
  );
  return { store, onOpenTask };
}

const withWebGL = (supported: boolean) =>
  vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation((() => (supported ? { getExtension: () => null } : null)) as never);

/** The sign over a desk or the couch, in the office itself rather than the list under it. */
const sign = (name: RegExp | string) =>
  within(screen.getByRole("region", { name: "The office" })).getByRole("button", { name });

describe("LiveView", () => {
  it("gives each running task a desk, oldest first, and a sign that says who is doing what", async () => {
    withWebGL(true);
    renderLive();
    expect(await screen.findByTestId("scene")).toBeTruthy();
    const office = scenes.at(-1)?.office;
    expect(office?.desks.map((d) => [d.taskId, d.phase])).toEqual([
      ["t1", "fixing"],
      ["t2", "working"],
    ]);
    expect(sign("Summarize my open PRs: Claude is fixing what GPT found")).toBeTruthy();
    expect(sign("Draft the release notes: GPT is working on it")).toBeTruthy();
    expect(screen.getByText("Must fix", { selector: "span.hidden" })).toBeTruthy();
    expect(screen.getByText(/^working ·/).textContent).toContain("working");
    // The scene is told about every sign, so it can place them.
    expect(scenes.at(-1)?.anchors.current.has("desk:t1")).toBe(true);
    expect(scenes.at(-1)?.anchors.current.has("note:t1")).toBe(true);
  });

  it("opens a card on a click: what is happening in plain words, then the task", async () => {
    withWebGL(true);
    const { onOpenTask } = renderLive();
    await screen.findByTestId("scene");
    const draft = sign(/^Draft the release notes/);
    fireEvent.click(draft);
    const card = screen.getByRole("complementary", { name: "GPT, at work" });
    expect(card.textContent).toContain("GPT is on it. Now: Writing.");
    expect(draft.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(card).getByRole("button", { name: "Open task" }));
    expect(onOpenTask).toHaveBeenCalledWith("t2");
    // A click on the desk in the scene does the same, and Escape closes the card.
    act(() => scenes.at(-1)?.onSelect("t1"));
    expect(screen.getByRole("complementary", { name: "Claude, at work" }).textContent).toContain(
      "GPT sent it back with something to fix. Claude is fixing it now.",
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("asks before it stops a task, and says so when stopping fails", async () => {
    withWebGL(true);
    const cancel = vi
      .spyOn(api, "cancelTask")
      .mockRejectedValueOnce(new Error("The server is down."));
    renderLive();
    await screen.findByTestId("scene");
    fireEvent.click(sign(/^Draft the release notes/));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(cancel).not.toHaveBeenCalled();
    expect(screen.getByText(/Stop this task\?/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep going" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Stop task" })));
    expect(cancel).toHaveBeenCalledWith("t2");
    expect(screen.getByRole("alert").textContent).toBe("The server is down.");
    cancel.mockResolvedValueOnce({ ok: true });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Stop task" })));
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("says when only one AI is set up, and where to add the other", async () => {
    withWebGL(true);
    renderLive(storeWithAgents(), vi.fn(), ["anthropic"]);
    expect(screen.getByText(/Only Claude is set up, so Claude checks its own work\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add GPT in Settings" }));
    expect(location.hash).toBe("#/settings");
  });

  it("shows an empty office with a way to start when nothing is running", async () => {
    withWebGL(true);
    renderLive(createStore());
    expect(screen.getByRole("heading", { name: "Nobody's working right now" })).toBeTruthy();
    expect(screen.getByText("Nobody working right now")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Go to projects" }));
    expect(location.hash).toBe("#/");
  });

  it("puts lately finished work on the couch with its own sign", async () => {
    withWebGL(true);
    const store = createStore();
    store.dispatch({
      type: "snapshot",
      tasks: [
        {
          ...task("t9", "Update the README", Date.now() - 120_000),
          status: "done",
          updatedAt: Date.now() - 60_000,
        },
      ],
      approvals: [],
    });
    renderLive(store);
    expect(
      screen.getByRole("button", { name: "Update the README: Done a minute ago" }),
    ).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Nobody's working right now" })).toBeNull();
    fireEvent.click(sign(/^Update the README/));
    const card = screen.getByRole("complementary", { name: "Claude, finished" });
    expect(card.textContent).toContain("Claude finished a minute ago. GPT checked it.");
    expect(within(card).queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("falls back to the list when the browser has no WebGL", () => {
    withWebGL(false);
    const { onOpenTask } = renderLive();
    expect(screen.getByText(/needs WebGL/)).toBeTruthy();
    expect(screen.queryByTestId("scene")).toBeNull();
    const list = screen.getByRole("list", { name: "Who's working on what" });
    expect(list.textContent).toContain("Claude is fixing what GPT found");
    fireEvent.click(within(list).getByRole("button", { name: /Draft the release notes/ }));
    fireEvent.click(screen.getByRole("button", { name: "Open task" }));
    expect(onOpenTask).toHaveBeenCalledWith("t2");
  });

  it("shows its own message when the office fails to load", async () => {
    withWebGL(true);
    sceneFails.now = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    renderLive();
    expect(await screen.findByText(/couldn't load/)).toBeTruthy();
    expect(screen.queryByText(/needs WebGL/)).toBeNull();
    expect(screen.getByRole("list", { name: "Who's working on what" })).toBeTruthy();
  });

  it("checks for WebGL once per page", () => {
    const spy = withWebGL(false);
    renderLive();
    cleanup();
    renderLive();
    expect(spy).toHaveBeenCalledTimes(2); // webgl2, then webgl, on the first mount only
  });
});

/** Lets the browser tell the app that the address after # changed. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

describe("App live view", () => {
  afterEach(() => {
    location.hash = "";
  });

  it("opens the live view from the sidebar, and a chat picked there", async () => {
    withWebGL(false);
    render(
      <StoreContext.Provider value={storeWithAgents()}>
        <App />
      </StoreContext.Provider>,
    );
    const live = screen.getByRole("button", { name: /^Live agents/ });
    expect(live.textContent).toContain("3");
    fireEvent.click(live);
    await settle();
    expect(live.getAttribute("aria-current")).toBe("page");
    const liveList = screen.getByRole("list", { name: "Who's working on what" });
    fireEvent.click(within(liveList).getByRole("button", { name: /Draft the release notes/ }));
    fireEvent.click(screen.getByRole("button", { name: "Open task" }));
    await settle();
    expect(live.getAttribute("aria-current")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Draft the release notes" })).toBeTruthy();
  });

  it("names a queued coding task in the live view and opens it on its project's page", async () => {
    withWebGL(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url === "/api/health"
          ? new Response(JSON.stringify({ ok: true, features: { queue: true } }))
          : new Response(
              JSON.stringify(url === "/api/projects/git" ? [] : { projects: [], items: {} }),
            ),
      ),
    );
    const store = createStore();
    store.dispatch({
      type: "projects",
      projects: [{ folder: "/app", name: "app", source: "startup" }],
    });
    store.dispatch({
      type: "queue",
      queue: {
        items: [
          {
            id: "q1",
            project: "/app",
            ask: "Add a dark mode toggle\nIn settings",
            status: "editing",
            doer: "anthropic",
            reviewer: "openai",
            sensitive: [],
            attempts: [],
            usage: { inputTokens: 0, outputTokens: 0 },
            createdAt: 0,
            updatedAt: 0,
          },
        ],
        settings: {},
        paused: false,
        runTokens: 0,
        projects: ["/app"],
        doers: ["anthropic"],
        limits: { taskTokens: 1, runTokens: 10 },
        atOnce: 3,
        maxAtOnce: 5,
      },
    });
    store.dispatch({
      type: "agent",
      event: {
        type: "agent.started",
        taskId: "q1",
        agentId: "q1:doer",
        vendor: "anthropic",
        model: "m",
        at: 1,
        role: "doer",
      },
    });
    render(
      <StoreContext.Provider value={store}>
        <App />
      </StoreContext.Provider>,
    );
    await act(async () => store.dispatch({ type: "connection", connected: true }));
    fireEvent.click(screen.getByRole("button", { name: /^Live agents/ }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /^Add a dark mode toggle/ }));
    fireEvent.click(screen.getByRole("button", { name: "Open task" }));
    await settle();
    expect(location.hash).toBe("#/p/%2Fapp/tasks/q1");
    expect(
      await screen.findByRole("heading", { level: 2, name: "Add a dark mode toggle" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "← All tasks" })).toBeTruthy();
  });
});
