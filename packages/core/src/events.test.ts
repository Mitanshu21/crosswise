import { describe, expect, it, vi } from "vitest";
import { type AgentEvent, EventBus } from "./events.js";

const event = (label: string): AgentEvent => ({
  type: "agent.state",
  taskId: "t1",
  agentId: "a1",
  vendor: "anthropic",
  model: "m",
  at: 0,
  state: "thinking",
  label,
});

const labels = (bus: EventBus, after: number) =>
  bus.since(after).map(({ event: e }) => (e.type === "agent.state" ? e.label : ""));

describe("EventBus", () => {
  it("numbers events from 1 and delivers them to every listener in order", () => {
    const bus = new EventBus();
    const a = vi.fn();
    const b = vi.fn();
    bus.subscribe(a);
    bus.subscribe(b);
    bus.publish(event("one"));
    bus.publish(event("two"));
    expect(a.mock.calls.map(([e]) => e.id)).toEqual([1, 2]);
    expect(b).toHaveBeenCalledTimes(2);
    expect(bus.lastId).toBe(2);
  });

  it("stops delivering after unsubscribe", () => {
    const bus = new EventBus();
    const listener = vi.fn();
    const off = bus.subscribe(listener);
    bus.publish(event("one"));
    off();
    bus.publish(event("two"));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("replays only events after the given id", () => {
    const bus = new EventBus();
    for (const label of ["a", "b", "c"]) bus.publish(event(label));
    expect(labels(bus, 0)).toEqual(["a", "b", "c"]);
    expect(labels(bus, 2)).toEqual(["c"]);
    expect(labels(bus, 3)).toEqual([]);
  });

  it("keeps only the newest events once the ring is full", () => {
    const bus = new EventBus({ capacity: 3 });
    for (const label of ["a", "b", "c", "d", "e"]) bus.publish(event(label));
    expect(labels(bus, 0)).toEqual(["c", "d", "e"]);
    expect(bus.since(0)[0]?.id).toBe(3);
    expect(labels(bus, 3)).toEqual(["d", "e"]);
  });

  it("keeps delivering when one listener throws and reports the error", () => {
    const onListenerError = vi.fn();
    const bus = new EventBus({ onListenerError });
    const failure = new Error("boom");
    bus.subscribe(() => {
      throw failure;
    });
    const healthy = vi.fn();
    bus.subscribe(healthy);
    bus.publish(event("one"));
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(onListenerError).toHaveBeenCalledWith(failure);
  });

  it("replays everything for an id this bus never issued", () => {
    const bus = new EventBus();
    for (const label of ["a", "b"]) bus.publish(event(label));
    expect(labels(bus, 500)).toEqual(["a", "b"]);
    expect(labels(bus, Number.NaN)).toEqual(["a", "b"]);
    expect(labels(bus, 1.5)).toEqual(["a", "b"]);
    expect(labels(bus, -1)).toEqual(["a", "b"]);
  });

  it("keeps id order when a listener publishes from inside a listener", () => {
    const bus = new EventBus();
    const first: number[] = [];
    const second: number[] = [];
    bus.subscribe(({ id }) => {
      first.push(id);
      if (id === 1) bus.publish(event("nested"));
    });
    bus.subscribe(({ id }) => second.push(id));
    bus.publish(event("outer"));
    expect(first).toEqual([1, 2]);
    expect(second).toEqual([1, 2]);
  });

  it("starts a listener added during a publish with the next event", () => {
    const bus = new EventBus();
    const late: number[] = [];
    bus.subscribe(({ id }) => {
      if (id === 1) bus.subscribe((e) => late.push(e.id));
    });
    bus.publish(event("one"));
    bus.publish(event("two"));
    expect(late).toEqual([2]);
  });

  it("delivers to everyone when the error handler itself throws", async () => {
    const handlerError = new Error("handler");
    const bus = new EventBus({
      onListenerError: () => {
        throw handlerError;
      },
    });
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      const received: number[] = [];
      bus.subscribe(({ id }) => {
        if (id === 1) {
          bus.publish(event("nested"));
          throw new Error("listener");
        }
      });
      bus.subscribe(({ id }) => received.push(id));
      bus.publish(event("outer"));
      expect(received).toEqual([1, 2]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(uncaught).toHaveBeenCalledWith(handlerError, "uncaughtException");
    } finally {
      process.off("uncaughtException", uncaught);
    }
  });

  it("does not call a listener removed earlier in the same publish", () => {
    const bus = new EventBus();
    const removed = vi.fn();
    let off = () => {};
    bus.subscribe(() => off());
    off = bus.subscribe(removed);
    bus.publish(event("one"));
    expect(removed).not.toHaveBeenCalled();
  });

  it("starts a listener re-added during a publish with the next event", () => {
    const bus = new EventBus();
    const calls: number[] = [];
    const listener = ({ id }: { id: number }) => calls.push(id);
    let off = () => {};
    bus.subscribe(({ id }) => {
      if (id === 1) {
        off();
        bus.subscribe(listener);
      }
    });
    off = bus.subscribe(listener);
    bus.publish(event("one"));
    bus.publish(event("two"));
    expect(calls).toEqual([2]);
  });

  it("treats each subscribe of the same function as its own subscription", () => {
    const bus = new EventBus();
    const listener = vi.fn();
    const offFirst = bus.subscribe(listener);
    bus.subscribe(listener);
    bus.publish(event("one"));
    offFirst();
    offFirst();
    bus.publish(event("two"));
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("logs listener errors to console.error by default", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const bus = new EventBus();
    bus.subscribe(() => {
      throw new Error("boom");
    });
    bus.publish(event("one"));
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  it("rejects a capacity that is not a positive integer", () => {
    expect(() => new EventBus({ capacity: 0 })).toThrow(RangeError);
    expect(() => new EventBus({ capacity: 1.5 })).toThrow(RangeError);
  });
});
