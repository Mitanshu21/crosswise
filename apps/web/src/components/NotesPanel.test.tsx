// @vitest-environment jsdom

import { MAX_NOTES as SERVER_MAX } from "@crosswise/server/notes";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { StoreContext } from "../hooks";
import { createStore } from "../store";
import { MAX_NOTES, NotesPanel } from "./NotesPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("NotesPanel", () => {
  it("uses the same limit as the server", () => {
    expect(MAX_NOTES).toBe(SERVER_MAX);
  });

  it("loads the notes, saves a change and says it's saved", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply({ text: "Keep it short.", updatedAt: 1 }))
      .mockResolvedValueOnce(reply({ text: "Keep it short. IST.", updatedAt: 2 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<NotesPanel />);
    const box = (await screen.findByDisplayValue("Keep it short.")) as HTMLTextAreaElement;
    const save = screen.getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.change(box, { target: { value: "Keep it short. IST. " } });
    expect(save.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      fireEvent.click(save);
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/notes",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ text: "Keep it short. IST. ", baseUpdatedAt: 1 }),
      }),
    );
    expect(screen.getByRole("status").textContent).toBe("Saved");
    expect(box.value).toBe("Keep it short. IST.");
    expect(save.hasAttribute("disabled")).toBe(true);
  });

  it("won't overwrite notes changed elsewhere, and offers to load them", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply({ text: "Mine", updatedAt: 1 }))
      .mockResolvedValueOnce(
        reply({ error: "changed", current: { text: "Theirs", updatedAt: 2 } }, 409),
      )
      .mockResolvedValueOnce(reply({ text: "Theirs", updatedAt: 2 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<NotesPanel />);
    const box = (await screen.findByDisplayValue("Mine")) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Mine, edited" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(screen.getByRole("status").textContent).toContain("changed somewhere else");
    expect(box.value).toBe("Mine, edited");
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load the newer notes" }));
    });
    expect(box.value).toBe("Theirs");
  });

  it("won't save past the limit and shows the count in red", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply({ text: "", updatedAt: 0 })));
    render(<NotesPanel />);
    const box = await screen.findByLabelText("Your notes");
    await act(async () => {});
    fireEvent.change(box, { target: { value: "x".repeat(MAX_NOTES + 1) } });
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/8,001 \/ 8,000/).className).toContain("rose");
  });

  it("says when saving fails and keeps what was typed", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply({ text: "", updatedAt: 0 }))
      .mockResolvedValueOnce(reply({ error: "database is down" }, 500));
    vi.stubGlobal("fetch", fetchMock);
    render(<NotesPanel />);
    const box = (await screen.findByLabelText("Your notes")) as HTMLTextAreaElement;
    await act(async () => {});
    fireEvent.change(box, { target: { value: "New note" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(screen.getByRole("status").textContent).toBe(
      "Couldn't save your notes: database is down",
    );
    expect(box.value).toBe("New note");
  });

  it("won't let anything be saved when the notes didn't load, and can try again", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply({ error: "offline" }, 503))
      .mockResolvedValueOnce(reply({ text: "Real notes", updatedAt: 3 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<NotesPanel />);
    expect(await screen.findByText("Couldn't load your notes: offline")).toBeTruthy();
    const box = screen.getByLabelText("Your notes") as HTMLTextAreaElement;
    expect(box.disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });
    expect(box.value).toBe("Real notes");
    expect(box.disabled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("locks the box while saving, so nothing typed is lost", async () => {
    let finish = (_: Response) => {};
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply({ text: "", updatedAt: 0 }))
      .mockReturnValueOnce(new Promise<Response>((resolve) => (finish = resolve)));
    vi.stubGlobal("fetch", fetchMock);
    render(<NotesPanel />);
    const box = (await screen.findByLabelText("Your notes")) as HTMLTextAreaElement;
    await act(async () => {});
    fireEvent.change(box, { target: { value: "Draft" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(box.disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("Saving…");
    await act(async () => finish(reply({ text: "Draft", updatedAt: 1 })));
    expect(box.disabled).toBe(false);
  });

  it("counts and limits the text as it will be saved, without the spaces at the ends", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply({ text: "", updatedAt: 0 })));
    render(<NotesPanel />);
    const box = await screen.findByLabelText("Your notes");
    await act(async () => {});
    fireEvent.change(box, { target: { value: `${"x".repeat(MAX_NOTES)}\n\n  ` } });
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(false);
  });

  it("keeps unsaved edits when you leave the notes and come back", async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply({ text: "Saved text", updatedAt: 1 }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <StoreContext.Provider value={createStore()}>
        <App />
      </StoreContext.Provider>,
    );
    const [notes] = screen.getAllByRole("button", { name: "Notes" });
    await act(async () => {
      notes?.click();
    });
    const box = (await screen.findByDisplayValue("Saved text")) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Unsaved draft" } });
    await act(async () => {
      notes?.click();
    });
    expect(screen.getByLabelText("What should Crosswise do?")).toBeTruthy();
    await act(async () => {
      notes?.click();
    });
    expect((screen.getByLabelText("Your notes") as HTMLTextAreaElement).value).toBe(
      "Unsaved draft",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("opens from the app and hides the task box while open", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply({ text: "", updatedAt: 0 })));
    render(
      <StoreContext.Provider value={createStore()}>
        <App />
      </StoreContext.Provider>,
    );
    expect(screen.getByLabelText("What should Crosswise do?")).toBeTruthy();
    const [notes] = screen.getAllByRole("button", { name: "Notes" });
    await act(async () => {
      notes?.click();
    });
    expect(screen.getByRole("heading", { name: "Your notes" })).toBeTruthy();
    expect(screen.queryByLabelText("What should Crosswise do?")).toBeNull();
  });
});
