import type { TaskService, TaskView } from "./tasks.js";

/** What a morning brief asks for. It only reads: anything it would send waits for the person. */
export const BRIEF_ASK = `Write my morning brief from GitHub. Find pull requests waiting for my review, my own open pull requests and where each one stands, and issues assigned to me that changed in the last day. Start with what needs me today, then list the rest briefly. Only read; don't post or change anything.`;

export interface ClockTime {
  hour: number;
  minute: number;
}

/** Reads a 24-hour "HH:MM", such as "08:30". */
export function parseClockTime(text: string): ClockTime | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text.trim());
  if (!match) return undefined;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/** Throws a RangeError for a name Intl doesn't know, such as "Mars/Base". */
export function checkTimeZone(timeZone: string): void {
  new Intl.DateTimeFormat("en-US", { timeZone });
}

interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function partsAt(at: number, timeZone: string): Parts {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, format);
  }
  const out: Record<string, number> = {};
  for (const { type, value } of format.formatToParts(at)) {
    if (type !== "literal") out[type] = Number(value);
  }
  return out as unknown as Parts;
}

/** How far the zone's wall clock is ahead of UTC at a moment, in milliseconds. */
function offsetAt(at: number, timeZone: string): number {
  const p = partsAt(at, timeZone);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(at / 1000) * 1000;
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * The moment a wall-clock time happens in a zone. A time that happens twice when clocks go back
 * gives the first. A time skipped when they go forward runs that much later, never earlier, as
 * 02:30 does at 03:30 on the night New York skips from 02:00 to 03:00.
 */
function fromWallClock(
  year: number,
  month: number,
  day: number,
  time: ClockTime,
  timeZone: string,
) {
  const wall = Date.UTC(year, month - 1, day, time.hour, time.minute);
  // A day either side covers every zone, even those 14 hours ahead of UTC.
  const candidates = [
    ...new Set([wall - DAY, wall, wall + DAY].map((probe) => wall - offsetAt(probe, timeZone))),
  ].sort((a, b) => a - b);
  const shows = (at: number) => {
    const p = partsAt(at, timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) === wall;
  };
  return candidates.find(shows) ?? (candidates.at(-1) as number);
}

/** The day in a zone, as "YYYY-MM-DD". */
export function localDay(at: number, timeZone: string): string {
  const { year, month, day } = partsAt(at, timeZone);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** The next moment, strictly after `now`, that the zone's clock shows `time`. */
export function nextRun(now: number, time: ClockTime, timeZone: string): number {
  const today = partsAt(now, timeZone);
  for (let ahead = 0; ahead < 3; ahead++) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + ahead));
    const at = fromWallClock(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      time,
      timeZone,
    );
    if (at > now) return at;
  }
  throw new Error("Could not work out the next brief time");
}

export interface BriefScheduleOptions {
  tasks: TaskService;
  time: ClockTime;
  timeZone: string;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

/**
 * Starts a brief each day at `time` in `timeZone`, unless one started in the two hours before,
 * such as from the app, or one is still running.
 */
export function scheduleBriefs(options: BriefScheduleOptions): { stop(): void; next(): number } {
  const { tasks, time, timeZone } = options;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms).unref());
  const clearTimer = options.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
  let timer: unknown;
  let target = 0;
  let stopped = false;

  const arm = () => {
    if (stopped) return;
    // From the target too, so a timer that fired a moment early doesn't pick the same time again.
    target = nextRun(Math.max(now(), target), time, timeZone);
    timer = setTimer(fire, Math.max(0, target - now()));
  };

  const fire = () => {
    if (stopped) return;
    // A timer can wake early after the machine sleeps; wait for the real moment.
    if (now() < target - 1000) {
      timer = setTimer(fire, target - now());
      return;
    }
    try {
      if (!hasRecentBrief(tasks, now()) && !runningBrief(tasks)) startBrief(tasks);
    } catch (error) {
      console.error("[crosswise] could not start the morning brief:", error);
    }
    arm();
  };

  arm();
  return {
    stop() {
      stopped = true;
      clearTimer(timer);
    },
    next: () => target,
  };
}

export function startBrief(tasks: TaskService): TaskView {
  return tasks.create(BRIEF_ASK, undefined, { origin: "brief" });
}

/** A brief started this close before the set time counts as that day's, so it isn't run twice. */
export const RECENT_BRIEF_MS = 2 * 60 * 60 * 1000;

function hasRecentBrief(tasks: TaskService, at: number): boolean {
  // One that failed or was cancelled didn't brief anyone, so it doesn't count.
  return tasks
    .list()
    .some(
      (t) =>
        t.origin === "brief" &&
        t.status !== "failed" &&
        t.status !== "cancelled" &&
        at - t.createdAt < RECENT_BRIEF_MS,
    );
}

/** A brief that is still working, so a second press doesn't start another paid run. */
export function runningBrief(tasks: TaskService): TaskView | undefined {
  return tasks
    .list()
    .find((t) => t.origin === "brief" && (t.status === "working" || t.status === "needs_you"));
}
