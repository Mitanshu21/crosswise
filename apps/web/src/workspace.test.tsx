// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { StoreContext } from "./hooks";
import { createStore } from "./store";
import type { ApprovalView, ProjectGit, ProjectInfo, QueueItem, QueueView } from "./types";
import {
  answered,
  heldBySpend,
  inbox,
  looksLikeQuestion,
  needsYou,
  projectCounts,
  projectState,
  queueLabel,
  queueReason,
  statusWord,
} from "./workspace";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const item = (patch: Partial<QueueItem>): QueueItem => ({
  id: "q1",
  project: "/home/mit/shop",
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

const queue = (items: QueueItem[]): QueueView => ({
  items,
  settings: {},
  paused: false,
  runTokens: 0,
  projects: ["/home/mit/shop", "/home/mit/blog"],
  doers: ["anthropic", "openai"],
  limits: { taskTokens: 1, runTokens: 10 },
  atOnce: 3,
  maxAtOnce: 5,
});

const projects: ProjectInfo[] = [
  { folder: "/home/mit/shop", name: "shop", source: "app", addedAt: 1 },
  { folder: "/home/mit/blog", name: "blog", source: "startup" },
];
const git: ProjectGit[] = [
  { folder: "/home/mit/shop", branch: "main", uncommitted: 2, unpushed: 1, origin: true },
  { folder: "/home/mit/blog", branch: "draft", uncommitted: 0, unpushed: 0, origin: true },
];

const approval: ApprovalView = {
  id: "a1",
  taskId: "t1",
  tool: "run_command",
  input: { command: "npm test" },
  verdict: null,
  standing: { folder: "/home/mit/shop" },
  createdAt: 5,
};

function start({
  items = [] as QueueItem[],
  approvals = [] as ApprovalView[],
  addProjects = true,
  answer = (_url: string, _init?: RequestInit): unknown => undefined,
  hash = "#/",
} = {}) {
  location.hash = hash;
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      const custom = answer(url, init);
      if (custom !== undefined) return custom instanceof Response ? custom : json(custom);
      if (url === "/api/health")
        return json({
          ok: true,
          features: { github: false, brief: null, queue: true, addProjects },
        });
      if (url === "/api/notes") return json({ text: "", updatedAt: 0 });
      if (url === "/api/projects/git") return json(git);
      if (url.startsWith("/api/projects/changes")) return json({ files: [], more: false });
      return json({ ok: true });
    }),
  );
  const store = createStore();
  store.dispatch({
    type: "snapshot",
    tasks: [
      {
        id: "t1",
        ask: "Check the shop's tests",
        status: "needs_you",
        doer: "anthropic",
        reviewer: "openai",
        verdicts: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: 0,
        updatedAt: 0,
      },
    ],
    approvals,
    queue: queue(items),
    projects,
  });
  render(
    <StoreContext.Provider value={store}>
      <App />
    </StoreContext.Provider>,
  );
  return { store, calls };
}

describe("workspace", () => {
  it("puts what needs you first on Home, across chats and projects", async () => {
    const { store, calls } = start({
      approvals: [approval],
      items: [
        item({ id: "r", ask: "Add CI", status: "ready", updatedAt: 9 }),
        item({
          id: "p",
          ask: "Rename",
          status: "parked",
          note: "Tests kept failing",
          updatedAt: 2,
        }),
        item({ id: "w", ask: "Fix paging", status: "editing" }),
        item({ id: "n", ask: "Later", status: "queued", project: "/home/mit/blog" }),
      ],
    });
    await act(async () => store.dispatch({ type: "connection", connected: true }));
    const needs = screen.getByRole("region", { name: "Needs you" });
    const rows = within(needs).getAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining("Add CI"),
      expect.stringContaining("npm test"),
      expect.stringContaining("Rename"),
    ]);
    expect(rows[2]?.textContent).toContain("shop · Tests kept failing");
    expect(within(needs).getAllByRole("button", { name: "Merge" })).toHaveLength(1);

    // Project cards: what each has going on, and its git state once read.
    const cards = within(screen.getByRole("region", { name: "Projects" })).getAllByRole("listitem");
    expect(cards[0]?.textContent).toContain("shop");
    expect(cards[0]?.textContent).toContain("2 need you · 1 working");
    // Its branch once git is read, and no file counts: those are on the project's own page.
    expect(await within(cards[0] as HTMLElement).findByText("main")).toBeTruthy();
    expect(cards[0]?.textContent).not.toMatch(/uncommitted|not pushed|files?\b/);
    expect(cards[1]?.textContent).toContain("1 up next");
    expect(calls.some((c) => c.url === "/api/projects/git")).toBe(true);

    // The sidebar says which project needs you and counts what's waiting.
    const sidebar = screen.getAllByRole("navigation", { name: "Projects" })[0] as HTMLElement;
    expect(within(sidebar).getByRole("button", { name: /shop, needs you/ })).toBeTruthy();
    expect(within(sidebar).getByRole("button", { name: /^blog$/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Needs you/ }).textContent).toContain("3");

    // A row opens where the work is.
    fireEvent.click(within(needs).getByText("npm test"));
    await settle();
    expect(location.hash).toBe("#/chats/t1");
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    await settle();
    fireEvent.click(within(screen.getByRole("region", { name: "Needs you" })).getByText("Rename"));
    await settle();
    expect(location.hash).toBe(`#/p/${encodeURIComponent("/home/mit/shop")}/tasks/p`);
    expect(await screen.findByRole("heading", { level: 2, name: "Rename" })).toBeTruthy();
  });

  it("opens a project from the sidebar with its tabs", async () => {
    const { store } = start({ items: [item({ id: "w", ask: "Fix paging", status: "editing" })] });
    await act(async () => store.dispatch({ type: "connection", connected: true }));
    const sidebar = screen.getAllByRole("navigation", { name: "Projects" })[0] as HTMLElement;
    fireEvent.click(within(sidebar).getByRole("button", { name: /^shop/ }));
    await settle();
    expect(await screen.findByRole("heading", { level: 1, name: "shop" })).toBeTruthy();
    const tabs = screen.getByRole("navigation", { name: "Project" });
    expect(
      within(tabs)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Tasks", "Changes", "Terminal"]);
    expect(screen.getByText("Fix paging")).toBeTruthy();
    fireEvent.click(within(tabs).getByRole("button", { name: "Changes" }));
    await settle();
    expect(location.hash).toBe(`#/p/${encodeURIComponent("/home/mit/shop")}/changes`);
  });

  it("opens the queued task from its command in the project's terminal", async () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const { store } = start({
      items: [item({ status: "ready" })],
      hash: "#/p/%2Fhome%2Fmit%2Fshop/terminal",
    });
    await act(async () =>
      store.dispatch({
        type: "processes",
        processes: [
          {
            id: "p1",
            command: "npm test",
            cwd: "/trees/q1",
            taskId: "q1",
            status: "exited",
            exitCode: 0,
            signal: null,
            startedAt: 1,
            ports: [],
          },
        ],
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Add a dark mode toggle" }));
    expect(location.hash).toBe("#/p/%2Fhome%2Fmit%2Fshop/tasks/q1");
    await settle();
  });

  it("keeps the app up when a page fails to draw, and recovers on the next page", async () => {
    const { store } = start({
      hash: `#/p/${encodeURIComponent("/home/mit/shop")}/changes`,
      answer: (url) => (url.startsWith("/api/projects/changes") ? { broken: true } : undefined),
    });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await act(async () => store.dispatch({ type: "connection", connected: true }));
      await settle();
      expect(screen.getByRole("alert").textContent).toContain("This page hit a problem");
      fireEvent.click(screen.getByRole("button", { name: "Home" }));
      await settle();
      expect(screen.getByRole("region", { name: "Needs you" })).toBeTruthy();
    } finally {
      quiet.mockRestore();
    }
  });

  it("starts a chat about a project picked in the ask box, listing only projects that are here", async () => {
    const { store, calls } = start({
      answer: (url, init) =>
        url === "/api/tasks" && init?.method === "POST"
          ? json(
              {
                ...JSON.parse(String(init.body)),
                id: "c9",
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
          : undefined,
    });
    act(() =>
      store.dispatch({
        type: "projects",
        projects: [
          ...projects,
          { folder: "/media/usb/old", name: "old", source: "app", missing: true },
        ],
      }),
    );
    await act(async () => store.dispatch({ type: "connection", connected: true }));
    const picker = screen.getByLabelText("Project to ask about") as HTMLSelectElement;
    expect([...picker.options].map((o) => o.textContent)).toEqual(["No project", "shop", "blog"]);
    fireEvent.change(picker, { target: { value: "/home/mit/shop" } });
    const box = screen.getByLabelText("What should Crosswise do?");
    expect(box.getAttribute("placeholder")).toContain("Ask about shop.");
    fireEvent.change(box, { target: { value: "Where is checkout?" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start" }));
    });
    expect(calls.find((c) => c.url === "/api/tasks")?.body).toEqual({
      ask: "Where is checkout?",
      project: "/home/mit/shop",
      review: "auto",
    });
    await settle();
    // A chat about a project opens in that project.
    expect(location.hash).toBe(`#/p/${encodeURIComponent("/home/mit/shop")}/tasks/a/c9`);
  });

  it("keeps a project's chats in the project: the box asks, and answers open in place", async () => {
    const shop = `#/p/${encodeURIComponent("/home/mit/shop")}`;
    const chat = (id: string, ask: string, project?: string) => ({
      id,
      ask,
      status: "done" as const,
      doer: "anthropic" as const,
      reviewer: "openai" as const,
      result: `Answer to ${ask}`,
      verdicts: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: 0,
      updatedAt: 0,
      ...(project ? { project } : {}),
    });
    const { store, calls } = start({
      // An old link to the Chat tab that was.
      hash: `${shop}/chat`,
      answer: (url, init) =>
        url === "/api/tasks" && init?.method === "POST"
          ? json(chat("n1", "How is it tested?", "/home/mit/shop"), 201)
          : undefined,
    });
    act(() =>
      store.dispatch({
        type: "snapshot",
        tasks: [
          chat("a", "Where is checkout?", "/home/mit/shop"),
          chat("b", "Blog question", "/home/mit/blog"),
          chat("c", "No project"),
        ],
        approvals: [],
        queue: queue([]),
        projects,
      }),
    );
    await act(async () => store.dispatch({ type: "connection", connected: true }));
    const answers = screen.getByRole("region", { name: "Answers" });
    expect(within(answers).getByText("Where is checkout?")).toBeTruthy();
    expect(within(answers).queryByText("Blog question")).toBeNull();
    expect(within(answers).queryByText("No project")).toBeNull();

    const box = screen.getByLabelText("Ask about shop, or describe a change");
    fireEvent.change(box, { target: { value: "How is it tested?" } });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    expect(calls.find((c) => c.url === "/api/tasks")?.body).toEqual({
      ask: "How is it tested?",
      doer: "anthropic",
      project: "/home/mit/shop",
      review: "auto",
    });
    // The answer opens here, in the project, never on the Chats page.
    expect(location.hash).toBe(`${shop}/tasks/a/n1`);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "← Back to shop" }));
    });
    await act(async () => {
      fireEvent.click(
        within(screen.getByRole("region", { name: "Answers" })).getByText("Where is checkout?"),
      );
    });
    expect(location.hash).toBe(`${shop}/tasks/a/a`);
    expect(screen.getByText("Answer to Where is checkout?")).toBeTruthy();
  });

  it("says when a linked project isn't there", async () => {
    const { store } = start({ hash: "#/p/%2Fnope/tasks" });
    await act(async () => store.dispatch({ type: "connection", connected: true }));
    expect(screen.getByText("That project isn't in Crosswise.")).toBeTruthy();
  });

  it("adds a project from the app only after a confirm step", async () => {
    const { store, calls } = start({
      answer: (url, init) => {
        if (url === "/api/projects/candidates") return ["/home/mit/notes-app", "/home/mit/api"];
        if (url === "/api/projects" && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { folder: string };
          if (body.folder === "/home/mit/api")
            return json({ error: "api is inside the git project /home/mit" }, 400);
          return json(
            { folder: "/home/mit/notes-app", name: "notes-app", source: "app", addedAt: 2 },
            201,
          );
        }
        return undefined;
      },
    });
    await act(async () => store.dispatch({ type: "connection", connected: true }));
    const [add] = screen.getAllByRole("button", { name: "Add project" });
    await act(async () => {
      fireEvent.click(add as HTMLElement);
    });
    const dialog = screen.getByRole("dialog", { name: "Add a project" });
    const found = await within(dialog).findByRole("list", { name: "Projects found" });
    fireEvent.click(within(found).getByText("api"));
    expect(screen.getByRole("dialog", { name: "Add api?" }).textContent).toContain(
      "Agents will be able to change files in this folder and run commands there.",
    );
    // Nothing is added until the person confirms.
    expect(calls.some((c) => c.url === "/api/projects" && c.method === "POST")).toBe(false);
    const confirm = () =>
      within(screen.getByRole("dialog")).getByRole("button", { name: "Add project" });
    await act(async () => {
      fireEvent.click(confirm());
    });
    expect(screen.getByRole("alert").textContent).toBe("api is inside the git project /home/mit");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.change(screen.getByLabelText("Project path"), {
      target: { value: "~/notes-app" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await act(async () => {
      fireEvent.click(confirm());
    });
    expect(
      calls.filter((c) => c.url === "/api/projects" && c.method === "POST").at(-1)?.body,
    ).toEqual({ folder: "~/notes-app", confirm: true });
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(location.hash).toBe(`#/p/${encodeURIComponent("/home/mit/notes-app")}/tasks`);
  });

  it("closes the add dialog with Esc, and hides adding when the server doesn't allow it", async () => {
    const first = start({ answer: (url) => (url === "/api/projects/candidates" ? [] : undefined) });
    await act(async () => first.store.dispatch({ type: "connection", connected: true }));
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Add project" })[0] as HTMLElement);
    });
    expect(await screen.findByText(/No new git projects found/)).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();

    const second = start({ addProjects: false });
    await act(async () => second.store.dispatch({ type: "connection", connected: true }));
    expect(screen.queryByRole("button", { name: "Add project" })).toBeNull();
    expect(screen.queryByText("+ Add project")).toBeNull();
  });

  it("opens the menu on a phone and closes it after a move", async () => {
    const { store } = start();
    await act(async () => store.dispatch({ type: "connection", connected: true }));
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    const drawer = screen.getByRole("dialog", { name: "Menu" });
    fireEvent.click(within(drawer).getByRole("button", { name: "Settings" }));
    expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull();
    expect(location.hash).toBe("#/settings");
    // Esc closes it too.
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull();
    await settle();
  });

  it("follows the project list as it changes", async () => {
    const { store } = start();
    act(() => store.dispatch({ type: "projects", projects: [projects[1] as ProjectInfo] }));
    const sidebar = screen.getAllByRole("navigation", { name: "Projects" })[0] as HTMLElement;
    expect(within(sidebar).queryByText("shop")).toBeNull();
    expect(within(sidebar).getByText("blog")).toBeTruthy();
  });
});

describe("why a task waits or stopped", () => {
  it("tells a question about the code from a change to make", () => {
    for (const ask of [
      "what tech stack we're using",
      "Which files handle login?",
      "How does the queue pick a reviewer",
      "explain the build setup",
      "Does it use Redux?",
      "the login page is slow?",
    ])
      expect([ask, looksLikeQuestion(ask)]).toEqual([ask, true]);
    for (const ask of [
      "Add a dark mode toggle",
      "Can you add dark mode?",
      "Please fix the login bug",
      "Fix the failing test?",
      "Do a refactor of the store",
      "",
    ])
      expect([ask, looksLikeQuestion(ask)]).toEqual([ask, false]);
  });

  it("gives every waiting or stopped task one plain word and the reason, then what to do", () => {
    const files = Array.from({ length: 20 }, (_, i) => `src/f${i}.ts`);
    const attempt = (tests: boolean, verdict: "pass" | "revise") => ({
      tests: { ok: tests, output: "" },
      verdict: { verdict, issues: [], confidence: 0.8 },
      refused: [],
      declined: [],
    });
    const cases: Array<[Partial<QueueItem>, string, string | undefined]> = [
      [
        { status: "blocked", wait: { kind: "uncommitted", count: 31, files, changing: true } },
        "Waiting",
        "31 uncommitted files, still changing: another app may be editing",
      ],
      [
        { status: "blocked", wait: { kind: "uncommitted", count: 1, files: ["a"] } },
        "Waiting",
        "1 uncommitted file: commit it, or start from the last commit",
      ],
      [
        { status: "blocked", wait: { kind: "no-commits" } },
        "Waiting",
        "No commits yet: make a first commit, and it starts",
      ],
      [
        { status: "parked", stop: "no-changes" },
        "Stopped",
        "No changes made: open it to see why, or ask it as a question",
      ],
      [
        // A question that went to the queue: its reply is the answer, so it needs nothing more.
        { status: "parked", stop: "no-changes", ask: "what tech stack this app uses" },
        "Answered",
        "It answered in words, changing no code: open it to read the reply",
      ],
      [
        { status: "parked", stop: "still-wrong", attempts: [attempt(true, "revise")] },
        "Stopped",
        "GPT's review failed twice: open it to see why",
      ],
      [
        { status: "parked", stop: "still-wrong", attempts: [attempt(false, "pass")] },
        "Stopped",
        "Tests failed twice: open it to see why",
      ],
      [
        { status: "parked", stop: "still-wrong", attempts: [attempt(false, "revise")] },
        "Stopped",
        "Tests and review failed twice: open it to see why",
      ],
      [
        { status: "parked", stop: "setup", note: "The setup command failed:\nx" },
        "Stopped",
        "Setup command failed: check Project settings",
      ],
      [{ status: "parked", stop: "limit" }, "Stopped", "Token limit reached"],
      [
        {
          status: "parked",
          stop: "error",
          note: "codex failed: command not found. Install codex and sign in",
        },
        "Stopped",
        "Codex isn't installed here, or isn't on the PATH",
      ],
      [
        { status: "parked", stop: "error", note: "claude failed: rate limited" },
        "Stopped",
        "claude failed: rate limited",
      ],
      // Saved before tasks said why: the note still shows.
      [
        { status: "blocked", note: "shop has 2 uncommitted files." },
        "Waiting",
        "shop has 2 uncommitted files.",
      ],
    ];
    for (const [patch, word, reason] of cases) {
      const task = item(patch);
      expect([statusWord(task), queueReason(task)]).toEqual([word, reason]);
    }
    expect(Object.values(queueLabel)).not.toContain("Parked");
    const question = item({ status: "parked", stop: "no-changes", ask: "What does it use?" });
    expect([answered(question), needsYou(question)]).toEqual([true, false]);
    const change = item({ status: "parked", stop: "no-changes" });
    expect([answered(change), needsYou(change)]).toEqual([false, true]);
  });

  it("shows on Home why each task waits, with the fix or Remove one press away", async () => {
    const waiting = item({
      id: "w",
      status: "blocked",
      updatedAt: 3,
      wait: { kind: "uncommitted", count: 31, files: ["a.ts"], changing: true },
    });
    const empty = item({ id: "n", status: "parked", stop: "no-changes", updatedAt: 2 });
    // A question that went to the queue: answered in words, so it doesn't wait on him.
    const question = item({
      id: "q",
      ask: "what tech stack this app uses",
      status: "parked",
      stop: "no-changes",
      updatedAt: 1,
    });
    const { calls } = start({
      items: [waiting, empty, question],
      answer: (url, init) =>
        url === "/api/tasks" && init?.method === "POST"
          ? json(
              {
                id: "c1",
                ask: "x",
                status: "working",
                doer: "anthropic",
                reviewer: "openai",
                verdicts: [],
                usage: { inputTokens: 0, outputTokens: 0 },
                createdAt: 1,
                updatedAt: 1,
                project: "/home/mit/shop",
              },
              201,
            )
          : undefined,
    });
    const needs = screen.getByRole("region", { name: "Needs you" });
    expect(within(needs).queryByText("Waiting on you")).toBeNull();
    expect(within(needs).queryByText("what tech stack this app uses")).toBeNull();
    expect(within(needs).getAllByText("Waiting")).toHaveLength(1);
    expect(within(needs).getByText("Stopped")).toBeTruthy();
    expect(
      within(needs).getByText(
        "shop · 31 uncommitted files, still changing: another app may be editing",
      ),
    ).toBeTruthy();
    expect(within(needs).getAllByRole("button", { name: "Remove" })).toHaveLength(2);
    await act(async () => {
      fireEvent.click(within(needs).getByRole("button", { name: "Use last commit" }));
    });
    expect(
      calls.some((c) => c.url === "/api/queue/w/from-last-commit" && c.method === "POST"),
    ).toBe(true);
    await act(async () => {
      fireEvent.click(within(needs).getByRole("button", { name: "Ask instead" }));
    });
    expect(calls.find((c) => c.url === "/api/tasks")?.body).toEqual({
      ask: "Add a dark mode toggle",
      doer: "anthropic",
      project: "/home/mit/shop",
      review: "auto",
    });
    // Asked now, so the stopped task goes, and the answer opens in the project.
    expect(calls.some((c) => c.url === "/api/queue/n" && c.method === "DELETE")).toBe(true);
    expect(location.hash).toBe(`#/p/${encodeURIComponent("/home/mit/shop")}/tasks/a/c1`);
  });

  it("removes a task from Needs you in one press, and asks first when it has work in it", async () => {
    const stopped = item({ id: "s", status: "parked", stop: "error", updatedAt: 2 });
    const ready = item({ id: "r", status: "ready", updatedAt: 1 });
    const { calls } = start({ items: [stopped, ready] });
    const needs = screen.getByRole("region", { name: "Needs you" });
    const [first, second] = within(needs).getAllByRole("button", { name: "Remove" });
    await act(async () => {
      fireEvent.click(first as HTMLElement);
    });
    expect(calls.some((c) => c.url === "/api/queue/s" && c.method === "DELETE")).toBe(true);
    await act(async () => {
      fireEvent.click(second as HTMLElement);
    });
    expect(calls.some((c) => c.url === "/api/queue/r" && c.method === "DELETE")).toBe(false);
    await act(async () => {
      fireEvent.click(within(needs).getByRole("button", { name: "Delete its work?" }));
    });
    expect(calls.some((c) => c.url === "/api/queue/r" && c.method === "DELETE")).toBe(true);
  });
});

describe("inbox and project state", () => {
  it("counts each project's tasks and picks its dot", () => {
    const items = [
      item({ status: "editing" }),
      item({ status: "ready" }),
      item({ status: "queued" }),
      item({ status: "pushed" }),
      item({ status: "blocked", project: "/other" }),
    ];
    const counts = projectCounts(items, "/home/mit/shop");
    expect(counts).toEqual({ working: 1, needs: 1, queued: 1, done: 1 });
    expect(projectState(counts)).toBe("needs");
    expect(projectState({ ...counts, needs: 0 })).toBe("working");
    expect(projectState({ working: 0, needs: 0, queued: 3, done: 0 })).toBe("idle");
    expect(projectState(counts, true)).toBe("missing");
    const entries = inbox({ approvals: [approval], queue: queue(items), tasks: [] });
    expect(entries.map((e) => e.kind)).toEqual(["approval", "queue", "queue"]);
    expect(entries[0]?.kind === "approval" && entries[0].title).toBe("A chat");
  });

  it("counts tasks held by the spend limit, but not by a pause the person chose", () => {
    const items = [item({}), item({ id: "q2" }), item({ id: "q3", status: "editing" })];
    expect(
      heldBySpend({ ...queue(items), paused: true, pauseNote: "The queue spent its limit." }),
    ).toBe(2);
    expect(heldBySpend({ ...queue(items), paused: true })).toBe(0);
    expect(heldBySpend(undefined)).toBe(0);
  });
});
