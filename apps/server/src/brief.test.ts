import { describe, expect, it, vi } from "vitest";
import {
  BRIEF_ASK,
  checkTimeZone,
  localDay,
  nextRun,
  parseClockTime,
  runningBrief,
  scheduleBriefs,
} from "./brief.js";
import type { TaskService, TaskView } from "./tasks.js";

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();

describe("brief times", () => {
  it("reads 24-hour times only", () => {
    expect(parseClockTime("08:30")).toEqual({ hour: 8, minute: 30 });
    expect(parseClockTime(" 23:59 ")).toEqual({ hour: 23, minute: 59 });
    for (const bad of ["8:30", "24:00", "08:60", "8.30", "08:30 am", ""]) {
      expect(parseClockTime(bad)).toBeUndefined();
    }
  });

  it("knows a real time zone from a made-up one", () => {
    expect(() => checkTimeZone("Asia/Kolkata")).not.toThrow();
    expect(() => checkTimeZone("Mars/Base")).toThrow(RangeError);
  });

  it("finds the next 08:30 in Bengaluru, today or tomorrow", () => {
    const time = { hour: 8, minute: 30 };
    // 08:30 IST is 03:00 UTC.
    expect(iso(nextRun(at("2026-12-30T01:00:00Z"), time, "Asia/Kolkata"))).toBe(
      "2026-12-30T03:00:00.000Z",
    );
    expect(iso(nextRun(at("2026-12-30T03:00:00Z"), time, "Asia/Kolkata"))).toBe(
      "2026-12-31T03:00:00.000Z",
    );
    // Late evening UTC is already the next day in India.
    expect(iso(nextRun(at("2026-12-30T20:00:00Z"), time, "Asia/Kolkata"))).toBe(
      "2026-12-31T03:00:00.000Z",
    );
  });

  it("follows clock changes in New York", () => {
    const time = { hour: 8, minute: 0 };
    // Before and after clocks go forward on March 8, 2026.
    expect(iso(nextRun(at("2026-03-07T14:00:00Z"), time, "America/New_York"))).toBe(
      "2026-03-08T12:00:00.000Z",
    );
    expect(iso(nextRun(at("2026-03-06T14:00:00Z"), time, "America/New_York"))).toBe(
      "2026-03-07T13:00:00.000Z",
    );
    // A time the change skips runs a gap's length later.
    const skipped = nextRun(
      at("2026-03-08T05:00:00Z"),
      { hour: 2, minute: 30 },
      "America/New_York",
    );
    expect(iso(skipped)).toBe("2026-03-08T07:30:00.000Z");
    // A time that happens twice when clocks go back on November 1 runs the first time.
    const twice = nextRun(at("2026-11-01T04:00:00Z"), { hour: 1, minute: 30 }, "America/New_York");
    expect(iso(twice)).toBe("2026-11-01T05:30:00.000Z");
  });

  it("handles zones far from UTC and unusual clock changes", () => {
    const cases: Array<[string, string, number, number, string]> = [
      // Chatham is UTC+12:45, +13:45 in summer; clocks jump from 02:45 to 03:45 on Sept 27, 2026,
      // so 03:00 doesn't happen that night and runs a gap's length later, at 04:00. 08:00 is a normal morning.
      ["Pacific/Chatham", "2026-09-26T12:00:00Z", 3, 0, "2026-09-27 04:00"],
      ["Pacific/Chatham", "2026-09-26T12:00:00Z", 8, 0, "2026-09-27 08:00"],
      // Auckland skips 02:00 to 03:00 the same night; a skipped 02:30 runs an hour later.
      ["Pacific/Auckland", "2026-09-26T12:00:00Z", 2, 30, "2026-09-27 03:30"],
      // Lord Howe moves by half an hour.
      ["Australia/Lord_Howe", "2026-10-03T12:00:00Z", 8, 0, "2026-10-04 08:00"],
      // Kathmandu is UTC+5:45.
      ["Asia/Kathmandu", "2026-12-30T00:00:00Z", 8, 30, "2026-12-30 08:30"],
      // Santiago changes at midnight.
      ["America/Santiago", "2026-09-05T12:00:00Z", 8, 0, "2026-09-06 08:00"],
    ];
    for (const [zone, from, hour, minute, expected] of cases) {
      const next = nextRun(at(from), { hour, minute }, zone);
      const shown = new Intl.DateTimeFormat("sv-SE", {
        timeZone: zone,
        dateStyle: "short",
        timeStyle: "short",
      }).format(next);
      expect(`${zone} ${shown}`).toBe(`${zone} ${expected}`);
      expect(next).toBeGreaterThan(at(from));
    }
  });

  it("runs a time that happens twice the first time, also in Auckland", () => {
    // Clocks go back from 03:00 to 02:00 on April 5, 2026; 02:30 happens twice.
    const next = nextRun(at("2026-04-04T12:00:00Z"), { hour: 2, minute: 30 }, "Pacific/Auckland");
    expect(iso(next)).toBe("2026-04-04T13:30:00.000Z");
  });

  it("names the day as the zone sees it", () => {
    expect(localDay(at("2026-12-30T20:00:00Z"), "Asia/Kolkata")).toBe("2026-12-31");
    expect(localDay(at("2026-12-30T20:00:00Z"), "UTC")).toBe("2026-12-30");
  });
});

describe("scheduleBriefs", () => {
  function setup(start: string, existing: TaskView[] = []) {
    let clock = at(start);
    const list = [...existing];
    const create = vi.fn((ask: string, _doer?: unknown, extra?: { origin?: "brief" }) => {
      const task = {
        id: `b${list.length}`,
        ask,
        createdAt: clock,
        origin: extra?.origin,
      } as TaskView;
      list.unshift(task);
      return task;
    });
    const tasks = { create, list: () => list } as unknown as TaskService;
    const timers: Array<{ run: () => void; ms: number }> = [];
    const schedule = scheduleBriefs({
      tasks,
      time: { hour: 8, minute: 30 },
      timeZone: "Asia/Kolkata",
      now: () => clock,
      setTimer: (run, ms) => {
        timers.push({ run, ms });
        return timers.length;
      },
      clearTimer: () => {},
    });
    const advance = (ms: number) => {
      clock += ms;
    };
    return { schedule, timers, create, advance, list };
  }

  it("starts a brief at the time and then waits for the next day", () => {
    const { schedule, timers, create, advance } = setup("2026-12-30T02:00:00Z");
    expect(timers[0]?.ms).toBe(60 * 60 * 1000);
    advance(60 * 60 * 1000);
    timers[0]?.run();
    expect(create).toHaveBeenCalledWith(BRIEF_ASK, undefined, { origin: "brief" });
    expect(iso(schedule.next())).toBe("2026-12-31T03:00:00.000Z");
    expect(timers[1]?.ms).toBe(24 * 60 * 60 * 1000);
  });

  it("skips the time when a brief started in the two hours before", () => {
    const earlier = { id: "x", origin: "brief", createdAt: at("2026-12-30T02:50:00Z") } as TaskView;
    const { timers, create, advance } = setup("2026-12-30T02:55:00Z", [earlier]);
    advance(5 * 60 * 1000);
    timers[0]?.run();
    expect(create).not.toHaveBeenCalled();
    expect(timers).toHaveLength(2);
  });

  it("still runs when the day's earlier brief was hours before", () => {
    const early = { id: "x", origin: "brief", createdAt: at("2026-12-29T19:00:00Z") } as TaskView;
    const { timers, create, advance } = setup("2026-12-30T02:00:00Z", [early]);
    advance(60 * 60 * 1000);
    timers[0]?.run();
    expect(create).toHaveBeenCalledOnce();
  });

  it("doesn't start another while a brief is still running, or count a failed one", () => {
    const running = {
      id: "r",
      origin: "brief",
      status: "working",
      createdAt: at("2026-12-29T03:00:00Z"),
    } as TaskView;
    const one = setup("2026-12-30T02:00:00Z", [running]);
    one.advance(60 * 60 * 1000);
    one.timers[0]?.run();
    expect(one.create).not.toHaveBeenCalled();

    const failed = {
      id: "f",
      origin: "brief",
      status: "failed",
      createdAt: at("2026-12-30T02:30:00Z"),
    } as TaskView;
    const two = setup("2026-12-30T02:40:00Z", [failed]);
    two.advance(20 * 60 * 1000);
    two.timers[0]?.run();
    expect(two.create).toHaveBeenCalledOnce();
  });

  it("finds a brief that is still running", () => {
    const list = [
      { id: "a", origin: "brief", status: "done" },
      { id: "b", status: "working" },
      { id: "c", origin: "brief", status: "needs_you" },
    ] as TaskView[];
    expect(runningBrief({ list: () => list } as unknown as TaskService)?.id).toBe("c");
    expect(
      runningBrief({ list: () => list.slice(0, 2) } as unknown as TaskService),
    ).toBeUndefined();
  });

  it("waits again when a timer wakes early", () => {
    const { timers, create, advance } = setup("2026-12-30T02:00:00Z");
    advance(30 * 60 * 1000);
    timers[0]?.run();
    expect(create).not.toHaveBeenCalled();
    expect(timers[1]?.ms).toBe(30 * 60 * 1000);
  });

  it("stops for good", () => {
    const { schedule, timers, create, advance } = setup("2026-12-30T02:00:00Z");
    schedule.stop();
    advance(60 * 60 * 1000);
    timers[0]?.run();
    expect(create).not.toHaveBeenCalled();
    expect(timers).toHaveLength(1);
  });

  it("keeps the schedule going when starting a brief fails", () => {
    const { timers, create, advance } = setup("2026-12-30T02:00:00Z");
    create.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    advance(60 * 60 * 1000);
    timers[0]?.run();
    expect(timers).toHaveLength(2);
    log.mockRestore();
  });
});
