// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, OFFLINE_AFTER_MS } from "./App";
import { Composer } from "./components/Composer";
import { StoreContext } from "./hooks";
import { createStore } from "./store";
import type { ApprovalView, TaskView } from "./types";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

/** Lets the browser tell the app that the address after # changed. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

const task = (patch: Partial<TaskView> = {}, omit: Array<keyof TaskView> = []): TaskView => {
  const value: TaskView = {
    id: "t1",
    ask: "Summarize my open PRs",
    status: "done",
    doer: "anthropic",
    reviewer: "openai",
    result: "You have 2 open PRs.",
    verdicts: [{ verdict: "pass", issues: [], confidence: 0.9 }],
    usage: { inputTokens: 100, outputTokens: 20 },
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  };
  for (const key of omit) delete value[key];
  return value;
};

/** Opens the app on `hash`, or on the first chat when there is one. */
function renderWith(tasks: TaskView[], approvals: ApprovalView[] = [], hash?: string) {
  location.hash = hash ?? (tasks[0] ? `#/chats/${tasks[0].id}` : "#/");
  const store = createStore();
  store.dispatch({ type: "snapshot", tasks, approvals });
  render(
    <StoreContext.Provider value={store}>
      <App />
    </StoreContext.Provider>,
  );
  return store;
}

describe("App", () => {
  it("shows the empty state with no chats", () => {
    renderWith([], [], "#/chats");
    expect(screen.getByText("Ask, then check what matters")).toBeTruthy();
  });

  it("says so when it can't reach the computer for a while, and not on a normal start", () => {
    vi.useFakeTimers();
    try {
      const store = renderWith([], [], "#/");
      const notice = /Can't reach Crosswise on your computer/;
      act(() => vi.advanceTimersByTime(OFFLINE_AFTER_MS - 100));
      expect(screen.queryByText(notice)).toBeNull();
      act(() => store.dispatch({ type: "connection", connected: true }));
      act(() => vi.advanceTimersByTime(OFFLINE_AFTER_MS * 2));
      expect(screen.queryByText(notice)).toBeNull();

      act(() => store.dispatch({ type: "connection", connected: false }));
      act(() => vi.advanceTimersByTime(OFFLINE_AFTER_MS));
      expect(screen.getByText(notice)).toBeTruthy();
      act(() => store.dispatch({ type: "connection", connected: true }));
      expect(screen.queryByText(notice)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a checked answer and who did and checked it", () => {
    renderWith([task()]);
    expect(screen.getByText("You have 2 open PRs.")).toBeTruthy();
    expect(screen.getByText(/Claude did it/)).toBeTruthy();
    expect(screen.getByText(/GPT checked it/)).toBeTruthy();
    expect(screen.getByText(/90% confident/)).toBeTruthy();
  });

  it("says when the same AI checked its own answer, and never calls it a cross-check", () => {
    renderWith([task({ reviewer: "anthropic" })]);
    expect(screen.getByText("Same-AI review")).toBeTruthy();
    expect(screen.getByText(/Claude checked it\s+in a fresh session/)).toBeTruthy();
    cleanup();
    renderWith([task()]);
    expect(screen.queryByText("Same-AI review")).toBeNull();
    expect(screen.getByText(/GPT checked it$/)).toBeTruthy();
  });

  it("offers no one to pick when only one AI is set up", () => {
    const store = createStore();
    render(
      <StoreContext.Provider value={store}>
        <Composer onCreated={() => {}} models={["openai"]} />
      </StoreContext.Provider>,
    );
    expect(screen.queryByRole("group", { name: "Who does the work" })).toBeNull();
    expect(screen.getByLabelText("What should Crosswise do?").getAttribute("placeholder")).toBe(
      "Ask anything.",
    );
    cleanup();
    render(
      <StoreContext.Provider value={store}>
        <Composer onCreated={() => {}} />
      </StoreContext.Provider>,
    );
    expect(screen.getByRole("group", { name: "Who does the work" })).toBeTruthy();
  });

  it("with no AI set up, sends nothing and points to Settings", () => {
    render(
      <StoreContext.Provider value={createStore()}>
        <Composer onCreated={() => {}} models={[]} />
      </StoreContext.Provider>,
    );
    fireEvent.change(screen.getByLabelText("What should Crosswise do?"), {
      target: { value: "Hello" },
    });
    expect(screen.getByRole("button", { name: "Start" }).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("group", { name: "Who does the work" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Set up your AIs" }));
    expect(location.hash).toBe("#/settings");
  });

  it("shows both versions when the models disagree", () => {
    renderWith([
      task({
        status: "disputed",
        original: "First take",
        result: "Second take",
        verdicts: [
          {
            verdict: "revise",
            issues: [{ claim: "PR #4", problem: "It is open", evidence: "" }],
            confidence: 0.5,
          },
          {
            verdict: "revise",
            issues: [{ claim: "PR #4", problem: "Still wrong", evidence: "" }],
            confidence: 0.5,
          },
        ],
      }),
    ]);
    expect(screen.getByText("First take")).toBeTruthy();
    expect(screen.getByText("Second take")).toBeTruthy();
    expect(screen.getByText("Still wrong")).toBeTruthy();
  });

  it("says why a chat ended without an answer, and asks the same thing again in one press", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(task({ id: "t2", status: "working" })), { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderWith([
      task(
        {
          status: "failed",
          project: "/code/app",
          error: "The server stopped while this task was running.",
        },
        ["result"],
      ),
    ]);
    expect(
      screen.getByText(
        "It stopped before an answer came back. The server stopped while this task was running.",
      ),
    ).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Ask again" }));
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tasks",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          ask: "Summarize my open PRs",
          doer: "anthropic",
          project: "/code/app",
          review: "always",
        }),
      }),
    );
    expect(location.hash).toBe("#/chats/t2");
  });

  it("double-checks an answer no AI reviewed, and shows what the reviewer found", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 202 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const store = renderWith([task({ noReview: true, verdicts: [] })]);
    expect(screen.getByText("Not reviewed")).toBeTruthy();
    expect(screen.getByText(/No AI reviewed this answer, to save tokens/)).toBeTruthy();
    expect(screen.getByText("120 tokens used")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Double-check with GPT" }));
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tasks/t1/check",
      expect.objectContaining({ method: "POST" }),
    );
    act(() =>
      store.dispatch({
        type: "task",
        task: task({ noReview: true, verdicts: [], checking: true }),
      }),
    );
    expect(screen.getByRole("button", { name: "Double-checking…" })).toHaveProperty(
      "disabled",
      true,
    );
    act(() =>
      store.dispatch({
        type: "task",
        task: task({
          verdicts: [
            {
              verdict: "revise",
              issues: [
                { claim: "2 open PRs", problem: "There are 3; one is a draft.", evidence: "" },
              ],
              confidence: 0.8,
            },
          ],
          usage: { inputTokens: 300, outputTokens: 40 },
        }),
      }),
    );
    expect(screen.getByText(/GPT found problems with this answer/)).toBeTruthy();
    expect(screen.getByText("There are 3; one is a draft.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Double-check/ })).toBeNull();
    expect(screen.getByText("340 tokens used")).toBeTruthy();
  });

  it("says when a double-check couldn't finish, and offers it again", () => {
    renderWith([task({ noReview: true, verdicts: [], checkError: "GPT timed out" })]);
    expect(screen.getByRole("alert").textContent).toBe(
      "The double-check didn't finish: GPT timed out",
    );
    expect(screen.getByRole("button", { name: "Double-check with GPT" })).toBeTruthy();
  });

  it("says a stopped chat was stopped by the person, without repeating the server's words", () => {
    renderWith([task({ status: "cancelled", error: "Cancelled by the person" }, ["result"])]);
    expect(screen.getByText("You stopped it.")).toBeTruthy();
    expect(screen.queryByText(/Cancelled by the person/)).toBeNull();
    expect(screen.getByRole("button", { name: "Ask again" })).toBeTruthy();
  });

  it("sends the person's answer to an approval", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderWith(
      [task({ status: "needs_you", verdicts: [] }, ["result"])],
      [
        {
          id: "ap1",
          taskId: "t1",
          tool: "send_comment",
          input: { body: "LGTM" },
          verdict: { verdict: "pass", issues: [], confidence: 0.8 },
          createdAt: 0,
        },
      ],
    );
    expect(screen.getByText(/looks right/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/approvals/ap1",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ approved: true }) }),
    );
  });

  it("shows a GitHub comment as the words that will be posted, and where", () => {
    renderWith(
      [task({ status: "needs_you", verdicts: [] }, ["result"])],
      [
        {
          id: "ap2",
          taskId: "t1",
          tool: "github_comment",
          input: { repo: "o/r", number: 7, body: "Thanks, merging after CI." },
          verdict: null,
          reviewError: "GPT timed out",
          createdAt: 0,
        },
      ],
    );
    expect(screen.getByRole("heading", { name: "Post this comment on o/r #7?" })).toBeTruthy();
    expect(screen.getByText("Thanks, merging after CI.")).toBeTruthy();
    expect(screen.getByText(/Second opinion unavailable: GPT timed out/)).toBeTruthy();
  });

  it("asks Allow once, Always allow in the project, or Deny for a command, and remembers it", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderWith(
      [task({ status: "needs_you", verdicts: [] }, ["result"])],
      [
        {
          id: "ap3",
          taskId: "t1",
          tool: "run_command",
          input: { command: "pnpm test", cwd: "web" },
          verdict: { verdict: "pass", issues: [], confidence: 0.8 },
          standing: {
            folder: "/Users/you/app/web",
            project: "/Users/you/app",
            pattern: "pnpm test *",
          },
          createdAt: 0,
        },
      ],
    );
    expect(
      screen.getByRole("heading", { name: "Run this command in /Users/you/app/web?" }),
    ).toBeTruthy();
    expect(screen.getByText("pnpm test")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Always allow…" }));
    // It starts on the narrowest choice: this exact command, in this project.
    expect((screen.getByRole("radio", { name: /Exactly/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("radio", { name: "In app" }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /Any pnpm test \*/ }));
    fireEvent.click(screen.getByRole("radio", { name: /In all projects/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Allow and save" }));
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/approvals/ap3",
      expect.objectContaining({
        body: JSON.stringify({ approved: true, remember: { pattern: true, everywhere: true } }),
      }),
    );
  });

  it("warns when a command has characters that don't show", () => {
    renderWith(
      [task({ status: "needs_you", verdicts: [] }, ["result"])],
      [
        {
          id: "ap5",
          taskId: "t1",
          tool: "run_command",
          input: { command: "ls \u202e# txt.exe" },
          verdict: null,
          standing: { folder: "/app", risk: "it uses shell syntax" },
          createdAt: 0,
        },
      ],
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "This command has hidden characters, so it may not be what it looks like.",
    );
  });

  it("says why a risky command always asks, and doesn't offer to allow it for good", () => {
    renderWith(
      [task({ status: "needs_you", verdicts: [] }, ["result"])],
      [
        {
          id: "ap4",
          taskId: "t1",
          tool: "start_process",
          input: { command: "rm -rf dist && pnpm dev" },
          verdict: null,
          standing: { folder: "/app", risk: "it deletes files" },
          createdAt: 0,
        },
      ],
    );
    expect(screen.getByRole("heading", { name: "Start this process in /app?" })).toBeTruthy();
    expect(screen.getByText("This command always asks, because it deletes files.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Always allow/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
  });

  it("offers a brief when GitHub is on, starts one and opens it", async () => {
    const brief = task(
      { id: "b1", ask: "Write my morning brief from GitHub.", origin: "brief", status: "working" },
      ["result"],
    );
    const fetchMock = vi.fn(async (url: string) =>
      url === "/api/health"
        ? new Response(
            JSON.stringify({
              ok: true,
              features: { github: true, brief: { at: "08:30", timeZone: "Asia/Kolkata" } },
            }),
          )
        : new Response(JSON.stringify(brief), { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const store = renderWith([], [], "#/chats");
    await act(async () => store.dispatch({ type: "connection", connected: true }));
    expect(screen.getByText("Brief every day at 08:30 (Asia/Kolkata)")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Brief me now" }));
    });
    await settle();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/brief",
      expect.objectContaining({ method: "POST" }),
    );
    expect(screen.getByRole("heading", { level: 1, name: "Morning brief" })).toBeTruthy();
  });

  it("hides the brief when the server has no GitHub tools", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: true, features: { github: false, brief: null } })),
      ),
    );
    const store = renderWith([], [], "#/chats");
    await act(async () => store.dispatch({ type: "connection", connected: true }));
    expect(screen.queryByRole("button", { name: "Brief me now" })).toBeNull();
  });

  it("does not send while an input method is still composing", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderWith([]);
    const box = screen.getByLabelText("What should Crosswise do?");
    fireEvent.change(box, { target: { value: "नमस्ते" } });
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows a new task at once and asks for a token on 401", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify(task({ id: "new", ask: "Fresh ask", status: "working" })), {
            status: 201,
          }),
      ),
    );
    const store = renderWith([task()]);
    fireEvent.change(screen.getByLabelText("What should Crosswise do?"), {
      target: { value: "Fresh ask" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start" }));
    });
    await settle();
    expect(screen.getByRole("heading", { level: 1, name: "Fresh ask" })).toBeTruthy();
    act(() => store.dispatch({ type: "auth-required" }));
    expect(screen.getByText("Enter your access token")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Access token"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(screen.getByRole("button", { name: "Checking…" })).toBeTruthy();
    expect(localStorage.getItem("crosswise.token")).toBe("wrong");
    act(() => store.dispatch({ type: "auth-required" }));
    expect(screen.getByText(/That token didn't work/)).toBeTruthy();
    act(() => store.dispatch({ type: "forbidden" }));
    expect(screen.getByText(/refused this address/)).toBeTruthy();
  });

  it("starts a task from the composer with Enter", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify(task({ id: "new" })), { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderWith([]);
    const box = screen.getByLabelText("What should Crosswise do?");
    fireEvent.change(box, { target: { value: "Check my calendar" } });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tasks",
      expect.objectContaining({
        body: JSON.stringify({ ask: "Check my calendar", review: "auto" }),
      }),
    );
  });
});
