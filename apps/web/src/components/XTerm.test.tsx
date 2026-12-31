// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import XTerm from "./XTerm";

const { terms, FakeTerminal } = vi.hoisted(() => {
  class FakeTerminal {
    written: string[] = [];
    resets = 0;
    disposed = false;
    constructor(readonly options: Record<string, unknown>) {
      terms.push(this);
    }
    keyHandler?: (event: KeyboardEvent) => boolean;
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      this.keyHandler = handler;
    }
    loadAddon() {}
    open() {}
    write(data: string) {
      this.written.push(data);
    }
    reset() {
      this.resets++;
      this.written = [];
    }
    dispose() {
      this.disposed = true;
    }
  }
  const terms: FakeTerminal[] = [];
  return { terms, FakeTerminal };
});
vi.mock("@xterm/xterm", () => ({ Terminal: FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static readonly CLOSED = 2;
  readyState = 1;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  readonly listeners = new Map<string, (e: MessageEvent) => void>();
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.listeners.set(type, fn);
  }
  emit(type: string, data: unknown, lastEventId = "") {
    this.listeners.get(type)?.(new MessageEvent(type, { data: JSON.stringify(data), lastEventId }));
  }
  fail() {
    this.readyState = FakeEventSource.CLOSED;
    this.onerror?.();
  }
  close() {
    this.closed = true;
  }
}

beforeEach(() => {
  FakeEventSource.instances = [];
  terms.length = 0;
  localStorage.clear();
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("XTerm", () => {
  it("writes a process's output, starts over on a reconnect, and marks the exit", () => {
    localStorage.setItem("crosswise.token", "a b");
    const { unmount } = render(<XTerm processId="p1" />);
    const es = FakeEventSource.instances[0];
    const term = terms[0];
    if (!es || !term) throw new Error("not started");
    expect(es.url).toBe("/api/processes/p1/output?token=a+b");
    expect(term.options.disableStdin).toBe(true);
    expect(term.keyHandler?.(new KeyboardEvent("keydown", { key: "Tab" }))).toBe(false);
    expect(term.keyHandler?.(new KeyboardEvent("keydown", { key: "c" }))).toBe(true);
    es.emit("output", { data: "one\n", initial: true });
    es.emit("output", { data: "two\n" });
    es.emit("output", { data: "one\ntwo\n", initial: true });
    expect(term.resets).toBe(2);
    expect(term.written).toEqual(["one\ntwo\n"]);
    es.emit("exit", { id: "p1", exitCode: 3, signal: null });
    expect(es.closed).toBe(true);
    expect(term.written.at(-1)).toContain("[exited with code 3]");
    unmount();
    expect(term.disposed).toBe(true);
  });

  it("opens the stream again from where it stopped after the browser gives up on it", () => {
    vi.useFakeTimers();
    try {
      const { unmount } = render(<XTerm processId="p5" />);
      const first = FakeEventSource.instances[0];
      first?.emit("output", { data: "a\n", initial: true }, "7-2");
      first?.fail();
      expect(terms[0]?.written.at(-1)).toContain("[connection lost, trying again]");
      vi.advanceTimersByTime(1000);
      const second = FakeEventSource.instances[1];
      expect(second?.url).toBe("/api/processes/p5/output?from=7-2");
      second?.fail();
      vi.advanceTimersByTime(1999);
      expect(FakeEventSource.instances).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(FakeEventSource.instances).toHaveLength(3);
      // Said once per loss, not on every failed try.
      expect(terms[0]?.written.filter((w) => w.includes("connection lost"))).toHaveLength(1);
      // A reopen that works, even with nothing new to send, ends that loss and resets the wait.
      FakeEventSource.instances[2]?.onopen?.();
      FakeEventSource.instances[2]?.fail();
      expect(terms[0]?.written.filter((w) => w.includes("connection lost"))).toHaveLength(2);
      vi.advanceTimersByTime(1000);
      expect(FakeEventSource.instances).toHaveLength(4);
      unmount();
      FakeEventSource.instances[3]?.fail();
      vi.advanceTimersByTime(60_000);
      expect(FakeEventSource.instances).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks output that wasn't kept or was skipped", () => {
    render(<XTerm processId="p4" />);
    const es = FakeEventSource.instances[0];
    es?.emit("output", { data: "tail\n", initial: true, truncated: true });
    es?.emit("output", { data: "later\n", skipped: true });
    const written = terms[0]?.written.join("") ?? "";
    expect(written.indexOf("[earlier output not kept]")).toBeLessThan(written.indexOf("tail"));
    expect(written.indexOf("[output skipped to catch up]")).toBeLessThan(written.indexOf("later"));
  });

  it("says which signal stopped it and closes the stream when it goes away", () => {
    const { unmount } = render(<XTerm processId="p2" />);
    const es = FakeEventSource.instances[0];
    es?.emit("exit", { id: "p2", exitCode: null, signal: "SIGTERM" });
    expect(terms[0]?.written.at(-1)).toContain("[stopped by SIGTERM]");
    const again = render(<XTerm processId="p3" />);
    again.unmount();
    expect(FakeEventSource.instances[1]?.closed).toBe(true);
    unmount();
  });
});
