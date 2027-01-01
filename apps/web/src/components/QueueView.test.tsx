// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreContext } from "../hooks";
import { createStore } from "../store";
import type { QueueView as Queue, QueueGit, QueueItem } from "../types";
import { QueueView } from "./QueueView";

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

function setup(
  state: Queue,
  answer: (url: string, init?: RequestInit) => unknown = () => ({ ok: true }),
) {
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
  const store = createStore();
  store.dispatch({ type: "queue", queue: state });
  render(
    <StoreContext.Provider value={store}>
      <QueueView />
    </StoreContext.Provider>,
  );
  return { calls, store };
}

describe("QueueView", () => {
  it("groups tasks by what they need, with their progress, change and checks", async () => {
    setup(
      queue({
        items: [
          item({ id: "a", ask: "Fix paging", status: "editing" }),
          item({
            id: "b",
            ask: "Add CI",
            status: "ready",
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
          item({
            id: "c",
            ask: "Rename things",
            status: "parked",
            note: "It still wasn't right after one send-back.",
          }),
          item({ id: "d", ask: "Later task" }),
        ],
      }),
    );
    const working = screen.getByRole("region", { name: "Working" });
    expect(within(working).getByText("Fix paging")).toBeTruthy();
    expect(within(working).getByText("Editing").closest("[aria-current]")).toBeTruthy();
    const needs = screen.getByRole("region", { name: "Needs you" });
    expect(within(needs).getByText("3 files ·")).toBeTruthy();
    expect(within(needs).getByText("Look closely: .github/workflows/ci.yml")).toBeTruthy();
    expect(within(needs).getByText("Tests passed")).toBeTruthy();
    expect(within(needs).getByText("Review: passed")).toBeTruthy();
    expect(within(needs).getByRole("alert").textContent).toBe(
      "It still wasn't right after one send-back.",
    );
    expect(
      within(screen.getByRole("region", { name: "Up next" })).getByText("Later task"),
    ).toBeTruthy();
    // Git status of the project, read from the server.
    expect(await screen.findByText("on main")).toBeTruthy();
    expect(screen.getByText("2 uncommitted files")).toBeTruthy();
    expect(screen.getByText("3 commits not pushed")).toBeTruthy();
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

  it("merges a ready task, pushes the project, and shows what went wrong", async () => {
    const { calls } = setup(
      queue({ items: [item({ status: "ready", base: { branch: "main", sha: "s" } })] }),
      (url) =>
        url.endsWith("/merge")
          ? json({ error: "Commit or stash the 2 changed files in app first" }, 409)
          : { ok: true },
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Merge into main" }));
    });
    expect(calls.some((c) => c.url === "/api/queue/q1/merge" && c.method === "POST")).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("Commit or stash");
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Push to origin" }));
    });
    expect(calls.find((c) => c.url === "/api/queue/push")?.body).toEqual({ project: "/code/app" });
    // Git is read again right after the push, not on the next timer.
    await act(async () => {});
    expect(calls.findLastIndex((c) => c.url === "/api/queue/git")).toBeGreaterThan(
      calls.findIndex((c) => c.url === "/api/queue/push"),
    );
  });

  it("saves the test and setup commands, and pauses the queue", async () => {
    const { calls } = setup(queue({ settings: { "/code/app": { test: "pnpm test" } } }), (url) =>
      url === "/api/queue/settings" ? { test: "pnpm test", setup: "pnpm install" } : { ok: true },
    );
    expect(screen.getByText("· tests: pnpm test")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Setup for a fresh folder"), {
      target: { value: "pnpm install" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save commands" }));
    });
    expect(calls.find((c) => c.url === "/api/queue/settings")?.body).toEqual({
      project: "/code/app",
      test: "pnpm test",
      setup: "pnpm install",
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    });
    expect(calls.some((c) => c.url === "/api/queue/pause")).toBe(true);
  });

  it("says why the queue paused itself, and offers to resume", () => {
    setup(queue({ paused: true, pauseNote: "The queue spent its limit of 30,000,000 tokens." }));
    expect(screen.getByText("Paused")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("spent its limit");
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
    expect(screen.getByText("1.2M / 30.0M")).toBeTruthy();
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
    );
    fireEvent.click(screen.getByRole("button", { name: "Show changes" }));
    const changes = await screen.findByRole("region", { name: "Changes" });
    expect(within(changes).getByText("+new").className).toContain("emerald");
    expect(within(changes).getByText("-old").className).toContain("rose");
    expect(within(changes).getByText(/Cut here/)).toBeTruthy();
  });

  it("discards only on a second press", async () => {
    const { calls } = setup(queue({ items: [item({ status: "parked" })] }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete its folder and branch?" }));
    });
    expect(calls.find((c) => c.method === "DELETE")?.url).toBe("/api/queue/q1");
  });

  it("keeps what's typed in the commands while other queue news arrives", async () => {
    const { store } = setup(queue());
    fireEvent.change(screen.getByLabelText("Test command"), { target: { value: "pnpm vitest" } });
    await act(async () => store.dispatch({ type: "queue", queue: queue({ runTokens: 5 }) }));
    expect((screen.getByLabelText("Test command") as HTMLInputElement).value).toBe("pnpm vitest");
    await act(async () =>
      store.dispatch({
        type: "queue",
        queue: queue({ settings: { "/code/app": { test: "make test" } } }),
      }),
    );
    expect((screen.getByLabelText("Test command") as HTMLInputElement).value).toBe("make test");
  });

  it("offers to push a branch that origin doesn't have yet", async () => {
    git.projects[0] = { folder: "/code/app", branch: "feature", uncommitted: 0, origin: true };
    try {
      setup(queue());
      expect(await screen.findByText("Not on origin yet")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Push to origin" })).toBeTruthy();
    } finally {
      git.projects[0] = {
        folder: "/code/app",
        branch: "main",
        uncommitted: 2,
        unpushed: 3,
        origin: true,
      };
    }
  });

  it("moves, cancels and starts over tasks", async () => {
    const { calls } = setup(
      queue({ items: [item({ id: "w" }), item({ id: "p", status: "parked", ask: "Parked one" })] }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Move up" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    });
    expect(calls.map((c) => c.url)).toEqual(
      expect.arrayContaining(["/api/queue/w/up", "/api/queue/w/cancel", "/api/queue/p/retry"]),
    );
  });
});
