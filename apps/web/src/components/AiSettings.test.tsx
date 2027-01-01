// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiView } from "../types";
import { AiSettings } from "./AiSettings";

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const both: AiView & { here: boolean } = {
  canRestart: true,
  here: true,
  sides: [
    {
      id: "claude",
      route: "subscription",
      check: { ok: true, detail: "Claude Code is signed in." },
    },
    {
      id: "gpt",
      route: "subscription",
      check: {
        ok: false,
        detail: "Codex isn't signed in.",
        fix: "Run codex login in a terminal on this computer.",
      },
    },
  ],
};

type Call = { url: string; method: string; body?: unknown };

const state = { back: false };

function serve(view: AiView & { here: boolean }, onPut?: (body: unknown) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      calls.push({ url, method, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (url === "/api/ai" && method === "PUT") return onPut?.(calls.at(-1)?.body) ?? reply(view);
      if (url === "/api/ai") return reply(view);
      if (url === "/api/restart") return reply({ restarting: true }, 202);
      // Down until the test brings it back, as a restart looks from the page.
      if (url === "/api/health")
        return state.back ? reply({ ok: true }) : Promise.reject(new Error("down"));
      return reply({ error: "Not found" }, 404);
    }),
  );
  return calls;
}

afterEach(() => {
  state.back = false;
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("AiSettings", () => {
  it("shows each AI's check, with the fix when it doesn't work", async () => {
    serve(both);
    render(<AiSettings />);
    await act(async () => {});
    expect(screen.getByText("Claude Code is signed in.")).toBeTruthy();
    expect(screen.getByText("Working")).toBeTruthy();
    expect(screen.getByText("Needs a fix")).toBeTruthy();
    expect(screen.getByText("Run codex login in a terminal on this computer.")).toBeTruthy();
    // Nothing changed, so nothing to save.
    expect(screen.queryByRole("button", { name: "Save and restart" })).toBeNull();
  });

  it("saves a switch to one AI with a key, then restarts and checks again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = serve(both);
    const restarted = vi.fn();
    window.addEventListener("crosswise:restarted", restarted);
    render(<AiSettings />);
    await act(async () => {});
    const gpt = screen.getByRole("group", { name: "How Crosswise reaches GPT" });
    fireEvent.click(gpt.querySelector('input[value="key"]') as HTMLInputElement);
    fireEvent.change(screen.getByLabelText("OpenAI API key"), {
      target: { value: "sk-proj-0123456789abcdefghij" },
    });
    const claude = screen.getByRole("group", { name: "How Crosswise reaches Claude" });
    fireEvent.click(claude.querySelector('input[value="off"]') as HTMLInputElement);
    expect(screen.getByText(/Crosswise restarts in a few seconds to use it/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save and restart" }));
    await act(async () => {});
    expect(screen.getByRole("status").textContent).toContain("Restarting Crosswise");
    state.back = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({
      claude: { route: "off" },
      gpt: { route: "key", key: "sk-proj-0123456789abcdefghij" },
    });
    expect(calls.some((c) => c.url === "/api/restart")).toBe(true);
    // The rest of the app hears it's back, so it reads the AIs it now has.
    expect(restarted).toHaveBeenCalledTimes(1);
    window.removeEventListener("crosswise:restarted", restarted);
    // Back up: it reads the AIs again.
    expect(calls.filter((c) => c.url === "/api/ai" && c.method === "GET")).toHaveLength(2);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("won't save with both off, and shows what the server refused", async () => {
    serve(both, () => reply({ error: "That looks like an Anthropic key." }, 400));
    render(<AiSettings />);
    await act(async () => {});
    for (const name of ["Claude", "GPT"]) {
      const group = screen.getByRole("group", { name: `How Crosswise reaches ${name}` });
      fireEvent.click(group.querySelector('input[value="off"]') as HTMLInputElement);
    }
    expect(screen.getByText("Keep at least one AI on.")).toBeTruthy();
    const save = screen.getByRole("button", { name: "Save and restart" });
    expect(save.hasAttribute("disabled")).toBe(true);
    const gpt = screen.getByRole("group", { name: "How Crosswise reaches GPT" });
    fireEvent.click(gpt.querySelector('input[value="key"]') as HTMLInputElement);
    fireEvent.change(screen.getByLabelText("OpenAI API key"), {
      target: { value: "sk-ant-0123456789abcdefghij" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save and restart" }));
    await act(async () => {});
    expect(screen.getByRole("alert").textContent).toBe("That looks like an Anthropic key.");
  });

  it("can't change anything from the phone, or what the environment decides", async () => {
    serve({
      ...both,
      here: false,
      sides: [
        { ...both.sides[0], fixedBy: "ANTHROPIC_API_KEY" } as AiView["sides"][number],
        both.sides[1] as AiView["sides"][number],
      ],
    });
    render(<AiSettings />);
    await act(async () => {});
    expect(
      screen.getByText(
        "Set by ANTHROPIC_API_KEY in the environment Crosswise starts with. Change it there.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("You can change these on the computer that runs Crosswise."),
    ).toBeTruthy();
    const gpt = screen.getByRole("group", { name: "How Crosswise reaches GPT" });
    expect(gpt.hasAttribute("disabled")).toBe(true);
  });

  it("says why it can't change them when Crosswise wasn't started with pnpm start", async () => {
    serve({ ...both, canRestart: false });
    render(<AiSettings />);
    await act(async () => {});
    expect(
      screen.getByText(/wasn't started with pnpm start, so it can't change these itself/),
    ).toBeTruthy();
  });
});
