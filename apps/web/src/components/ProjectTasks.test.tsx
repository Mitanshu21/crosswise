// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreContext } from "../hooks";
import { createStore } from "../store";
import type { ProjectInfo, QueueView as Queue, QueueGit, QueueItem } from "../types";
import { ProjectPage } from "./ProjectPage";
import { ProjectTasks } from "./ProjectTasks";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const item = (patch: Partial<QueueItem>): QueueItem => ({
  id: "q1",
  project: "/code/app",
  ask: "Add a dark mode toggle",
  status: "queued",
  doer: "anthropic",
  reviewer: "openai",
  sensitive: [],
  attempts: [],
  usage: { inputTokens: 0, outputTokens: 0 },
  createdAt: 0,
  updatedAt: 0,
  ...patch,
});

const queue = (patch: Partial<Queue> = {}): Queue => ({
  items: [],
  settings: {},
  paused: false,
  runTokens: 1_200_000,
  projects: ["/code/app"],
  doers: ["anthropic", "openai"],
  limits: { taskTokens: 5_000_000, runTokens: 30_000_000 },
  ...patch,
});

const git: QueueGit = {
  projects: [{ folder: "/code/app", branch: "main", uncommitted: 2, unpushed: 3, origin: true }],
  items: { q1: { uncommitted: 0 } },
};

const project: ProjectInfo = { folder: "/code/app", name: "app", source: "app" };

function stubFetch(answer: (url: string, init?: RequestInit) => unknown) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url === "/api/queue/git") return json(git);
      const reply = answer(url, init);
      return reply instanceof Response ? reply : json(reply);
    }),
  );
  return calls;
}

/** The task list, or one task opened when `taskId` is set. */
function setup(
  state: Queue,
  answer: (url: string, init?: RequestInit) => unknown = () => ({ ok: true }),
  taskId?: string,
) {
  const calls = stubFetch(answer);
  const store = createStore();
  store.dispatch({ type: "queue", queue: state });
  const opened: Array<string | undefined> = [];
  const view = render(
    <StoreContext.Provider value={store}>
      <ProjectTasks project="/code/app" taskId={taskId} onOpen={(id) => opened.push(id)} />
    </StoreContext.Provider>,
  );
  return { calls, store, opened, view };
}

/** The whole project page, with its git status already read. */
function setupPage(
  state: Queue,
  answer: (url: string, init?: RequestInit) => unknown = () => ({ ok: true }),
  models?: Array<"anthropic" | "openai">,
) {
  const calls = stubFetch(answer);
  const store = createStore();
  store.dispatch({ type: "queue", queue: state });
  store.dispatch({ type: "projects", projects: [project] });
  store.dispatch({ type: "project-git", git: git.projects });
  render(
    <StoreContext.Provider value={store}>
      <ProjectPage
        project={project}
        tab="tasks"
        task={undefined}
        features={{
          github: false,
          brief: null,
          queue: true,
          addProjects: true,
          ...(models ? { models } : {}),
        }}
      />
    </StoreContext.Provider>,
  );
  return { calls, store };
}
describe("ProjectTasks", () => {
  it("lists tasks grouped by what they need, one line each, with no file changes", () => {
    const { opened } = setup(
      queue({
        items: [
          item({ id: "a", ask: "Fix paging", status: "editing" }),
          item({
            id: "b",
            ask: "Add CI\nWith a lint step",
            status: "ready",
            base: { branch: "main", sha: "s" },
            change: { files: 3, added: 20, removed: 4, paths: [".github/workflows/ci.yml"] },
          }),
          item({
            id: "c",
            ask: "Rename things",
            status: "parked",
            note: "It still wasn't right after one send-back.\nMore detail.",
          }),
          item({ id: "d", ask: "Later task" }),
          item({ id: "e", project: "/code/other", ask: "Another project's task" }),
        ],
      }),
    );
    const regions = screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"));
    expect(regions).toEqual(["Needs you", "Working", "Up next"]);
    const needs = screen.getByRole("region", { name: "Needs you" });
    expect(within(needs).getByText("Add CI")).toBeTruthy();
    expect(within(needs).getByText("Ready to merge")).toBeTruthy();
    expect(within(needs).getByText("Tests and GPT's review passed")).toBeTruthy();
    expect(within(needs).getByText("It still wasn't right after one send-back.")).toBeTruthy();
    expect(within(needs).queryByText(/files/)).toBeNull();
    expect(within(needs).queryByText("With a lint step")).toBeNull();
    const working = screen.getByRole("region", { name: "Working" });
    expect(within(working).getByText("Claude is editing")).toBeTruthy();
    expect(screen.queryByText("Another project's task")).toBeNull();
    // One action at most on a row: only a ready task offers it.
    expect(screen.getAllByRole("button", { name: "Merge" })).toHaveLength(1);
    fireEvent.click(screen.getByText("Rename things"));
    expect(opened).toEqual(["c"]);
  });

  it("opens a task with its progress, change and checks", async () => {
    const { opened } = setup(
      queue({
        items: [
          item({
            id: "b",
            ask: "Add CI",
            status: "ready",
            folder: "/wt/b",
            base: { branch: "main", sha: "s" },
            change: { files: 3, added: 20, removed: 4, paths: [".github/workflows/ci.yml"] },
            sensitive: [".github/workflows/ci.yml"],
            attempts: [
              {
                refused: [],
                declined: [],
                summary: "Added a workflow.",
                tests: { ok: true, output: "" },
                verdict: { verdict: "pass", issues: [], confidence: 0.9 },
              },
            ],
          }),
        ],
      }),
      undefined,
      "b",
    );
    expect(screen.getByRole("heading", { level: 2, name: "Add CI" })).toBeTruthy();
    expect(screen.getByText("Ready").closest("[aria-current]")).toBeTruthy();
    expect(screen.getByText("3 files ·")).toBeTruthy();
    expect(screen.getByText("Look closely: .github/workflows/ci.yml")).toBeTruthy();
    expect(screen.getByText("Tests passed")).toBeTruthy();
    expect(screen.getByText("Review: passed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Merge into main" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "← All tasks" }));
    expect(opened).toEqual([undefined]);
  });

  it("says so when an opened task is gone", () => {
    setup(queue(), undefined, "gone");
    expect(screen.getByText("That task isn't in the list any more.")).toBeTruthy();
  });

  it("adds a task, with Ctrl+Enter too, and picks who edits", async () => {
    const { calls } = setup(queue(), () => item({}));
    const box = screen.getByLabelText("A coding task for app");
    fireEvent.change(box, { target: { value: "Add a toggle" } });
    fireEvent.change(screen.getByLabelText("Who edits"), { target: { value: "openai" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add to queue" }));
    });
    expect(calls.find((c) => c.url === "/api/queue" && c.method === "POST")?.body).toEqual({
      project: "/code/app",
      ask: "Add a toggle",
      doer: "openai",
    });
    expect((box as HTMLTextAreaElement).value).toBe("");
    fireEvent.change(box, { target: { value: "Another" } });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    });
    expect(calls.filter((c) => c.url === "/api/queue" && c.method === "POST")).toHaveLength(2);
  });

  it("adds a task on Enter, but not on Shift+Enter or while a word is being composed", async () => {
    const { calls } = setup(queue(), () => item({}));
    const box = screen.getByLabelText("A coding task for app");
    const posts = () => calls.filter((c) => c.url === "/api/queue" && c.method === "POST").length;
    fireEvent.change(box, { target: { value: "Add a toggle" } });
    for (const key of [
      { key: "Enter", shiftKey: true },
      { key: "Enter", isComposing: true },
      // Safari marks the Enter that confirms an input method's word only by this key code.
      { key: "Enter", keyCode: 229 },
    ]) {
      await act(async () => {
        fireEvent.keyDown(box, key);
      });
    }
    expect(posts()).toBe(0);
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    expect(posts()).toBe(1);
  });

  it("on a touch screen, keeps Enter for a new line and sends with the button", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)" }));
    const { calls } = setup(queue(), () => item({}));
    const box = screen.getByLabelText("A coding task for app");
    fireEvent.change(box, { target: { value: "Add a toggle" } });
    const enter = fireEvent.keyDown(box, { key: "Enter" });
    expect(enter).toBe(true); // not prevented, so the keyboard adds its line
    expect(calls.some((c) => c.url === "/api/queue")).toBe(false);
    expect(screen.queryByText(/Enter to add/)).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add to queue" }));
    });
    expect(calls.filter((c) => c.url === "/api/queue")).toHaveLength(1);
  });

  it("says what a waiting task waits on, lists the files, and offers both ways on", async () => {
    const files = Array.from({ length: 20 }, (_, i) => `src/f${i}.ts`);
    const waiting = item({
      status: "blocked",
      note: "31 files in app aren't committed.",
      wait: { kind: "uncommitted", count: 31, files, changing: true },
    });
    const list = setup(queue({ items: [waiting] }));
    expect(screen.queryByText("Waiting on you")).toBeNull();
    expect(screen.getByText("Waiting")).toBeTruthy();
    expect(
      screen.getByText("31 uncommitted files, still changing: another app may be editing"),
    ).toBeTruthy();
    const use = screen.getByRole("button", { name: "Use last commit" });
    expect(use.getAttribute("title")).toBe(
      "Start from your last commit. Your 31 uncommitted files aren't included, and stay as they are.",
    );
    await act(async () => {
      fireEvent.click(use);
    });
    expect(list.calls.some((c) => c.url === "/api/queue/q1/from-last-commit")).toBe(true);
    list.view.unmount();

    const opened = setup(queue({ items: [waiting] }), undefined, "q1");
    expect(screen.queryByText("Waiting on you")).toBeNull();
    expect(screen.getByText("Waiting")).toBeTruthy();
    expect(screen.getByText("These 31 files aren't committed:")).toBeTruthy();
    expect(screen.getByText("src/f19.ts")).toBeTruthy();
    expect(screen.getByText("and 11 more")).toBeTruthy();
    expect(
      screen.getByText(/Merging the task later\s+still needs them committed or stashed/),
    ).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    });
    expect(opened.calls.some((c) => c.url === "/api/queue/q1/retry")).toBe(true);
  });

  it("turns a question into a chat, and still queues it if asked", async () => {
    location.hash = "#/";
    const { calls } = setup(queue(), (url) =>
      url === "/api/tasks"
        ? json(
            {
              id: "c7",
              ask: "x",
              status: "working",
              doer: "anthropic",
              reviewer: "openai",
              verdicts: [],
              usage: { inputTokens: 0, outputTokens: 0 },
              createdAt: 1,
              updatedAt: 1,
            },
            201,
          )
        : item({}),
    );
    const box = screen.getByLabelText("A coding task for app");
    fireEvent.change(box, { target: { value: "what tech stack we're using" } });
    expect(screen.getByText(/This reads like a question/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ask in Chat" })).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    expect(calls.find((c) => c.url === "/api/tasks")?.body).toEqual({
      ask: "what tech stack we're using",
      project: "/code/app",
    });
    expect(calls.some((c) => c.url === "/api/queue")).toBe(false);
    expect(location.hash).toBe("#/chats/c7");

    fireEvent.change(box, { target: { value: "which files handle login?" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add to queue" }));
    });
    expect(calls.find((c) => c.url === "/api/queue")?.body).toMatchObject({
      ask: "which files handle login?",
    });
    fireEvent.change(box, { target: { value: "Add a dark mode toggle" } });
    expect(screen.queryByText(/This reads like a question/)).toBeNull();
  });

  it("merges from the row, and shows what went wrong", async () => {
    const { calls } = setup(
      queue({ items: [item({ status: "ready", base: { branch: "main", sha: "s" } })] }),
      (url) =>
        url.endsWith("/merge")
          ? json({ error: "Commit or stash the 2 changed files in app first" }, 409)
          : { ok: true },
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    });
    expect(calls.some((c) => c.url === "/api/queue/q1/merge" && c.method === "POST")).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("Commit or stash");
  });

  it("says why the queue paused itself, and resumes it", async () => {
    const { calls } = setup(
      queue({ paused: true, pauseNote: "The queue spent its limit of 30,000,000 tokens." }),
    );
    expect(screen.getByRole("status").textContent).toContain("spent its limit");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    });
    expect(calls.some((c) => c.url === "/api/queue/resume")).toBe(true);
  });

  it("shows the change as a colored diff", async () => {
    setup(
      queue({
        items: [
          item({ status: "parked", change: { files: 1, added: 1, removed: 1, paths: ["a.ts"] } }),
        ],
      }),
      (url) =>
        url.endsWith("/diff")
          ? { text: "diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new\n", cut: true }
          : { ok: true },
      "q1",
    );
    fireEvent.click(screen.getByRole("button", { name: "Show changes" }));
    const changes = await screen.findByRole("region", { name: "Changes" });
    expect(within(changes).getByText("+new").className).toContain("emerald");
    expect(within(changes).getByText("-old").className).toContain("rose");
    expect(within(changes).getByText(/Cut here/)).toBeTruthy();
  });

  it("shows files a task left uncommitted in its folder", async () => {
    git.items.q1 = { uncommitted: 2 };
    try {
      setup(queue({ items: [item({ status: "parked", folder: "/wt/q1" })] }), undefined, "q1");
      expect(await screen.findByText("2 files not committed yet")).toBeTruthy();
    } finally {
      git.items.q1 = { uncommitted: 0 };
    }
  });

  it("discards only on a second press", async () => {
    const { calls } = setup(queue({ items: [item({ status: "parked" })] }), undefined, "q1");
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete its folder and branch?" }));
    });
    expect(calls.find((c) => c.method === "DELETE")?.url).toBe("/api/queue/q1");
  });

  it("moves, cancels and tries stopped tasks again", async () => {
    const { calls, view } = setup(queue({ items: [item({ id: "w" })] }), undefined, "w");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Move up" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    view.unmount();
    const parked = setup(
      queue({ items: [item({ id: "p", status: "parked", ask: "Parked one" })] }),
      undefined,
      "p",
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });
    expect(calls.map((c) => c.url)).toEqual(
      expect.arrayContaining(["/api/queue/w/up", "/api/queue/w/cancel"]),
    );
    expect(parked.calls.map((c) => c.url)).toContain("/api/queue/p/retry");
  });
});

describe("ProjectPage", () => {
  it("shows the project's git state and pushes it", async () => {
    const { calls } = setupPage(queue(), (url) =>
      url === "/api/projects/push"
        ? json({ error: "Push failed: rejected (non-fast-forward)" }, 409)
        : { ok: true },
    );
    expect(screen.getByRole("heading", { name: "app" })).toBeTruthy();
    expect(screen.getByText("on main")).toBeTruthy();
    expect(screen.getByText("2 uncommitted files")).toBeTruthy();
    expect(screen.getByText("3 commits not pushed")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Push" }));
    });
    expect(calls.find((c) => c.url === "/api/projects/push")?.body).toEqual({
      folder: "/code/app",
    });
    expect(screen.getByRole("alert").textContent).toContain("non-fast-forward");
  });

  it("offers to push a branch that origin doesn't have yet", () => {
    stubFetch(() => ({ files: [], more: false }));
    const store = createStore();
    store.dispatch({ type: "queue", queue: queue() });
    store.dispatch({
      type: "project-git",
      git: [{ folder: "/code/app", branch: "feature", uncommitted: 0, origin: true }],
    });
    render(
      <StoreContext.Provider value={store}>
        <ProjectPage project={project} tab="tasks" task={undefined} features={undefined} />
      </StoreContext.Provider>,
    );
    expect(screen.getByText("Not on origin yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Push" })).toBeTruthy();
  });

  it("saves the test and setup commands, and keeps typing while queue news arrives", async () => {
    const { calls, store } = setupPage(
      queue({ settings: { "/code/app": { test: "pnpm test" } } }),
      (url) =>
        url === "/api/queue/settings" ? { test: "pnpm test", setup: "pnpm install" } : { ok: true },
    );
    fireEvent.click(screen.getByRole("button", { name: "Project settings" }));
    fireEvent.change(screen.getByLabelText("Setup for a fresh folder"), {
      target: { value: "pnpm install" },
    });
    await act(async () =>
      store.dispatch({
        type: "queue",
        queue: queue({ runTokens: 5, settings: { "/code/app": { test: "pnpm test" } } }),
      }),
    );
    expect((screen.getByLabelText("Setup for a fresh folder") as HTMLInputElement).value).toBe(
      "pnpm install",
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save commands" }));
    });
    expect(calls.find((c) => c.url === "/api/queue/settings")?.body).toEqual({
      project: "/code/app",
      test: "pnpm test",
      setup: "pnpm install",
    });
  });

  it("lets a project have the same AI review, and says so on its tasks", async () => {
    location.hash = "#/p/x";
    const { calls } = setupPage(queue({ settings: { "/code/app": { test: "pnpm test" } } }));
    fireEvent.click(screen.getByRole("button", { name: "Project settings" }));
    const picker = screen.getByLabelText("Reviewed by") as HTMLSelectElement;
    expect(picker.value).toBe("other");
    await act(async () => {
      fireEvent.change(picker, { target: { value: "same" } });
    });
    // The saved commands go along, so picking a reviewer never clears them.
    expect(calls.find((c) => c.url === "/api/queue/settings")?.body).toEqual({
      project: "/code/app",
      test: "pnpm test",
      review: "same",
    });
  });

  it("explains, with only one AI, that it reviews its own work", () => {
    location.hash = "#/p/x";
    setupPage(queue(), undefined, ["anthropic"]);
    fireEvent.click(screen.getByRole("button", { name: "Project settings" }));
    expect(screen.queryByLabelText("Reviewed by")).toBeNull();
    expect(
      screen.getByText(/Only Claude is set up, so Claude reviews its own work here, in a/),
    ).toBeTruthy();
  });

  it("never shows a same-AI review as a cross-check", () => {
    setup(
      queue({
        items: [
          item({ id: "a", ask: "Same AI task", reviewer: "anthropic" }),
          item({ id: "b", ask: "Cross task", doer: "openai", reviewer: "anthropic" }),
        ],
      }),
    );
    expect(screen.getByText("Claude edits, then reviews it in a fresh session")).toBeTruthy();
    expect(screen.getByText("GPT edits, Claude reviews")).toBeTruthy();
    cleanup();
    setup(
      queue({ items: [item({ id: "a", reviewer: "anthropic", status: "reviewing" })] }),
      undefined,
      "a",
    );
    expect(screen.getAllByText("Same-AI review").length).toBeGreaterThan(0);
    expect(screen.getByText(/Claude reviews\s+in a fresh session/)).toBeTruthy();
  });

  it("removes a project added in the app only on a second press", async () => {
    location.hash = "#/p/x";
    const { calls } = setupPage(queue());
    fireEvent.click(screen.getByRole("button", { name: "Project settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove project" }));
    expect(calls.some((c) => c.url === "/api/projects/remove")).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove app?" }));
    });
    expect(calls.find((c) => c.url === "/api/projects/remove")?.body).toEqual({
      folder: "/code/app",
    });
    expect(location.hash).toBe("#/");
  });

  it("lists what isn't committed or pushed on the Changes tab", async () => {
    stubFetch((url) =>
      url.startsWith("/api/projects/changes")
        ? {
            files: [
              { status: " M", path: "src/a.ts" },
              { status: "??", path: "notes.md" },
            ],
            more: false,
            commits: [{ sha: "abc1234", subject: "Add paging" }],
          }
        : { ok: true },
    );
    const store = createStore();
    store.dispatch({ type: "project-git", git: git.projects });
    render(
      <StoreContext.Provider value={store}>
        <ProjectPage project={project} tab="changes" task={undefined} features={undefined} />
      </StoreContext.Provider>,
    );
    const files = await screen.findByRole("region", { name: "Not committed" });
    expect(within(files).getByText("src/a.ts")).toBeTruthy();
    expect(within(files).getByText("Changed")).toBeTruthy();
    expect(within(files).getByText("New")).toBeTruthy();
    const commits = screen.getByRole("region", { name: "Not pushed" });
    expect(within(commits).getByText("Add paging")).toBeTruthy();
    // No queue on this server, so no Tasks tab.
    expect(screen.queryByRole("button", { name: "Tasks" })).toBeNull();
  });
});
