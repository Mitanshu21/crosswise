// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { StoreContext } from "../hooks";
import type { AgentSceneProps } from "../scene/AgentScene";
import { createStore } from "../store";
import type { AgentEvent, TaskView } from "../types";
import { LiveView, resetWebGLCheck } from "./LiveView";

const scenes: AgentSceneProps[] = [];
const sceneFails = { now: false };
vi.mock("../scene/AgentScene", () => ({
  default: (props: AgentSceneProps) => {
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
      label: "Waiting for the work",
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

function renderLive(store = storeWithAgents(), onOpenTask = vi.fn()) {
  render(
    <StoreContext.Provider value={store}>
      <LiveView onOpenTask={onOpenTask} />
    </StoreContext.Provider>,
  );
  return { store, onOpenTask };
}

const withWebGL = (supported: boolean) =>
  vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation((() => (supported ? { getExtension: () => null } : null)) as never);

describe("LiveView", () => {
  it("lists what each agent is doing, grouped by task, and opens a task", () => {
    withWebGL(false);
    const { onOpenTask } = renderLive();
    expect(screen.getByText("3 agents on 2 tasks")).toBeTruthy();
    expect(screen.getByText("Reading pull requests")).toBeTruthy();
    expect(screen.getByText("Waiting for the work")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Summarize my open PRs/ }));
    expect(onOpenTask).toHaveBeenCalledWith("t1");
  });

  it("falls back to the list when the browser has no WebGL", () => {
    withWebGL(false);
    renderLive();
    expect(screen.getByText(/needs WebGL/)).toBeTruthy();
    expect(screen.queryByTestId("scene")).toBeNull();
  });

  it("hands the scene the layout, oldest task in the middle, and labels each agent", async () => {
    withWebGL(true);
    const { onOpenTask } = renderLive();
    expect(await screen.findByTestId("scene")).toBeTruthy();
    const props = scenes.at(-1);
    expect(props?.layout.stations.map((s) => s.taskId)).toEqual(["t1", "t2"]);
    expect(props?.layout.placements).toHaveLength(3);
    expect(props?.labels.current.size).toBe(3);
    expect(props?.labelKey).toBe("t1:doer t1:reviewer t2:doer");
    act(() => props?.onPick("t2"));
    expect(onOpenTask).toHaveBeenCalledWith("t2");
  });

  it("drops an agent from the view once it is done", async () => {
    withWebGL(true);
    const { store } = renderLive();
    await screen.findByTestId("scene");
    act(() =>
      store.dispatch({
        type: "agent",
        event: {
          type: "agent.state",
          taskId: "t2",
          agentId: "t2:doer",
          vendor: "openai",
          model: "m",
          at: 9,
          state: "done",
          label: "Done",
        },
      }),
    );
    expect(scenes.at(-1)?.layout.placements).toHaveLength(2);
    expect(screen.getByText("2 agents on 1 task")).toBeTruthy();
  });

  it("shows its own message when the 3D view fails to load", async () => {
    withWebGL(true);
    sceneFails.now = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    renderLive();
    expect(await screen.findByText(/couldn't load/)).toBeTruthy();
    expect(screen.queryByText(/needs WebGL/)).toBeNull();
    expect(screen.getByText("3 agents on 2 tasks")).toBeTruthy();
  });

  it("checks for WebGL once per page", () => {
    const spy = withWebGL(false);
    renderLive();
    cleanup();
    renderLive();
    expect(spy).toHaveBeenCalledTimes(2); // webgl2, then webgl, on the first mount only
  });

  it("says so when nothing is running", async () => {
    withWebGL(true);
    renderLive(createStore());
    expect(screen.getByText(/No agents are running/)).toBeTruthy();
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
    const liveList = screen.getByText("3 agents on 2 tasks").closest("div");
    if (!liveList) throw new Error("no list");
    fireEvent.click(within(liveList).getByRole("button", { name: /Draft the release notes/ }));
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
    fireEvent.click(screen.getByRole("button", { name: /Queue: Add a dark mode toggle/ }));
    await settle();
    expect(location.hash).toBe("#/p/%2Fapp/tasks/q1");
    expect(
      await screen.findByRole("heading", { level: 2, name: "Add a dark mode toggle" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "← All tasks" })).toBeTruthy();
  });
});
