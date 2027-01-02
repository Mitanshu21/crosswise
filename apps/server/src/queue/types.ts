import type { Usage, Vendor, Verdict } from "@crosswise/core";
import type { DiffStat } from "./git.js";

/**
 * Where a queued task stands. It moves from queued through editing, testing and reviewing to
 * ready, then merged and pushed on the person's tap; parked when it failed twice.
 */
export type QueueStatus =
  | "queued"
  /** Waiting on something only the person can fix, such as unsaved changes in the project. */
  | "blocked"
  | "editing"
  | "testing"
  | "reviewing"
  /** Tests passed and the other model passed the change: it waits for the person to merge it. */
  | "ready"
  /** Failed twice, or stopped by a limit: kept with its folder for the person to look at. */
  | "parked"
  | "cancelled"
  | "merged"
  | "pushed";

export interface QueueAttempt {
  /** What the doer said it did. */
  summary?: string;
  /** Why the change was reviewed, or why not, such as "Review skipped: 4 lines in 1 file". */
  reviewNote?: string;
  /** Exit code and the end of the test output, or why no tests ran. */
  tests?: { ok: boolean; output: string };
  verdict?: Verdict;
  /** Why the attempt failed, when it didn't get as far as a verdict. */
  error?: string;
  /** Tool uses the doer's sandbox refused. */
  refused: string[];
  /** Commands it asked to run that weren't allowed. */
  declined: string[];
  /** How many of the person's additions it was given. */
  seen?: number;
}

/** Why a task waits, so the app can say it plainly and offer the fix. */
export type QueueWait =
  | {
      kind: "uncommitted";
      /** How many files aren't committed, and the first of them. */
      count: number;
      files: string[];
      /** True when the files changed since the last look: another app may be writing there. */
      changing?: boolean;
    }
  | { kind: "no-commits" }
  | { kind: "no-branch" }
  /** Too little free disk space for a new task folder: bytes free, and the least it needs. */
  | { kind: "disk"; free: number; need: number };

/** What each task folder takes on the disk, and what's free, for the person to tidy up. */
export interface QueueStorage {
  /** Folders of tasks in the list, biggest first. */
  folders: Array<{
    id: string;
    project: string;
    ask: string;
    status: QueueStatus;
    bytes: number | null;
    updatedAt: number;
  }>;
  /** Folders under the task folder root that no task in the list owns. */
  leftover: Array<{ folder: string; bytes: number | null }>;
  /** Free space on the disk that holds the task folders, when it can be read. */
  free: number | null;
  /** Stopped and cancelled tasks' folders are removed after this many days; 0 keeps them. */
  keepDays: number;
  /** New tasks wait while less than this many bytes are free. */
  minFree: number;
}

/** Why a task stopped, so the app can offer the right next step. */
export type QueueStop = "still-wrong" | "no-changes" | "setup" | "limit" | "error";

export interface QueueItem {
  id: string;
  /** The project folder, one of CROSSWISE_PROJECTS. */
  project: string;
  ask: string;
  status: QueueStatus;
  /** Why it's blocked or parked, or what went wrong. */
  note?: string;
  /** What a blocked task waits for. */
  wait?: QueueWait;
  /** Why a parked task stopped. */
  stop?: QueueStop;
  /** The person chose to start from the last commit, leaving uncommitted files out. */
  fromLastCommit?: boolean;
  /** Set when the person chose no review: only the tests, if any, check the change. */
  noReview?: true;
  /** Set when the project reviews every change, small ones too. */
  alwaysReview?: true;
  doer: Vendor;
  reviewer: Vendor;
  /** The branch it was started from and the commit it started at. */
  base?: { branch: string; sha: string };
  /** Its own branch and folder, once started. */
  branch?: string;
  folder?: string;
  /** Its last commit on its branch. */
  head?: string;
  /** What changed from base to head. */
  change?: DiffStat;
  /** Paths the change touches that deserve a closer look, such as CI settings. */
  sensitive: string[];
  /** What the person added after giving the task, oldest first. */
  more?: QueueMore[];
  /** Set when the person asked for more on a finished task: where that round of tries starts. */
  round?: { attempt: number; tokens: number };
  /** Every try, oldest first: up to two a round, the first and the send-back. */
  attempts: QueueAttempt[];
  usage: Usage;
  /** The merge commit on the base branch, once merged. */
  merged?: string;
  createdAt: number;
  updatedAt: number;
}

/** Instructions the person added to a task after giving it. */
export interface QueueMore {
  text: string;
  at: number;
}

/** What the person set for each project: how to get a fresh folder ready, and how to test it. */
export interface ProjectSettings {
  /** Runs once in each new task folder before the agent starts, such as `pnpm install`. */
  setup?: string;
  /** Runs after each attempt; a task is ready only when it passes. */
  test?: string;
  /**
   * When a change is reviewed. Left out, Auto: a small change the tests checked, or a
   * documentation change, skips it. "always" reviews every change; "none" leaves the tests.
   */
  review?: "always" | "none";
  /** "same" has the AI that made a change review it, in a fresh session, not the other AI. */
  reviewer?: "same";
}

export interface QueueState {
  items: QueueItem[];
  settings: Record<string, ProjectSettings>;
  paused: boolean;
  /** Why the queue paused itself, such as its spend limit. */
  pauseNote?: string;
  /** Tokens spent since the queue was last started or resumed. */
  runTokens: number;
  /** How many tasks run at the same time, across all projects; left out, the default. */
  atOnce?: number;
}

/** The queue as the app sees it. */
export interface QueueView extends QueueState {
  /** The project folders tasks can be queued for. */
  projects: string[];
  /** The vendors that can do a task. */
  doers: Vendor[];
  limits: { taskTokens: number; runTokens: number };
  /** How many tasks run at the same time, and the most that can be chosen. */
  atOnce: number;
  maxAtOnce: number;
}

export interface ProjectGit {
  folder: string;
  branch?: string;
  /** Files with changes not committed yet. */
  uncommitted: number;
  /** Commits not on the upstream, or on origin's branch of that name; undefined when neither exists. */
  unpushed?: number;
  /** True when the project has a remote named origin to push to. */
  origin: boolean;
}

export interface QueueGit {
  projects: ProjectGit[];
  /** For each task with a folder: files with changes not committed yet. */
  items: Record<string, { uncommitted: number }>;
}
