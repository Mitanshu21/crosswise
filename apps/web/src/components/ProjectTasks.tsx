import { type FormEvent, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { useStore } from "../hooks";
import { navigate } from "../routes";
import type {
  ProjectSettings as ProjectSettingsType,
  QueueView as Queue,
  QueueItem,
  QueueStatus,
  TaskView,
  Vendor,
} from "../types";
import {
  answered,
  plural as count,
  needsYou,
  queueReason,
  QUEUE_RUNNING as RUNNING,
  statusWord,
} from "../workspace";
import { Markdown } from "./Markdown";
import { ProjectBox } from "./ProjectBox";
import { QueueFixButton, RemoveButton } from "./QueueFix";
import { TaskDetail } from "./TaskDetail";
import { Added, canEdit, EditAsk, TellMore } from "./TaskMore";
import {
  Button,
  Chip,
  NoReviewBadge,
  SameAiBadge,
  StatusBadge,
  taskTitle,
  VendorDot,
  vendorName,
} from "./ui";

const STEPS: Array<{ status: QueueStatus; label: string }> = [
  { status: "queued", label: "Queued" },
  { status: "editing", label: "Editing" },
  { status: "testing", label: "Testing" },
  { status: "reviewing", label: "Reviewing" },
  { status: "ready", label: "Ready" },
  { status: "merged", label: "Merged" },
  { status: "pushed", label: "Pushed" },
];

/** The badge on an opened task that waits or stopped. */
const BADGES: Partial<Record<QueueStatus, string>> = {
  blocked: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  parked: "bg-rose-500/10 text-rose-700 dark:text-rose-300",
  cancelled: "bg-zinc-500/10 text-zinc-600 dark:text-zinc-400",
};

/** Most diff lines drawn at once, so a huge change can't freeze the page. */
const MAX_LINES = 4000;

const GROUPS: Array<{ title: string; has: (item: QueueItem) => boolean }> = [
  { title: "Needs you", has: needsYou },
  { title: "Working", has: (item) => RUNNING.has(item.status) },
  { title: "Up next", has: (item) => item.status === "queued" },
  {
    title: "Done",
    has: (item) => ["merged", "pushed", "cancelled"].includes(item.status) || answered(item),
  },
];

const PILLS: Record<"needs" | "working" | "next" | "done", string> = {
  needs: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  working: "bg-sky-500/10 text-sky-700 dark:text-sky-300",
  next: "bg-zinc-500/10 text-zinc-600 dark:text-zinc-400",
  done: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
};
const pill = (item: QueueItem) =>
  needsYou(item)
    ? PILLS.needs
    : RUNNING.has(item.status)
      ? PILLS.working
      : item.status === "queued" || item.status === "cancelled"
        ? PILLS.next
        : PILLS.done;

const folderName = (folder: string) => folder.split("/").filter(Boolean).at(-1) ?? folder;
const tokens = (n: number) =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1)}M`
    : n >= 1000
      ? `${Math.round(n / 1000)}k`
      : String(n);

type Run = (work: () => Promise<unknown>) => Promise<void>;

function useRun(): [string | undefined, Run, (error: string | undefined) => void] {
  const [error, setError] = useState<string>();
  const run: Run = async (work) => {
    setError(undefined);
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "That didn't work");
    }
  };
  return [error, run, setError];
}

function Problem({ error }: { error: string | undefined }) {
  if (!error) return null;
  return (
    <p
      role="alert"
      className="rounded-lg bg-rose-500/10 px-3 py-2 text-sm text-rose-700 dark:text-rose-300"
    >
      {error}
    </p>
  );
}

/**
 * A project's work in one place: a box that answers a question or makes a task, the coding tasks
 * grouped by what they need, and the answers, which open here rather than in Chats.
 */
export function ProjectTasks({
  project,
  taskId,
  answerId,
  models,
  queueOn,
  onOpen,
  onAnswer,
}: {
  project: string;
  taskId?: string | undefined;
  answerId?: string | undefined;
  /** The AIs that can answer and review. */
  models: readonly Vendor[];
  /** True when coding tasks can run here: Claude Code or Codex is signed in. */
  queueOn: boolean;
  onOpen: (id: string | undefined) => void;
  onAnswer: (id: string | undefined) => void;
}) {
  const queue = useStore((s) => s.queue);
  const tasks = useStore((s) => s.tasks);
  const [error, run, setError] = useRun();
  const [added, setAdded] = useState<string>();
  const items = queue?.items.filter((item) => item.project === project) ?? [];
  const justAdded = items.find(
    (item) => item.id === added && item.status !== "merged" && item.status !== "pushed",
  );
  const open = taskId ? items.find((item) => item.id === taskId) : undefined;

  if (answerId) {
    const answer = tasks.find((t) => t.id === answerId);
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={() => onAnswer(undefined)}
          className="text-sm text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
        >
          ← Back to {folderName(project)}
        </button>
        {answer ? (
          <>
            <TaskDetail key={answer.id} task={answer} />
            {queueOn && answer.status !== "working" && answer.status !== "needs_you" && (
              <div className="mx-auto max-w-3xl space-y-2">
                <Problem error={error} />
                <Button
                  title="Make what you asked as a change, in a folder of its own, then check it"
                  onClick={() =>
                    void run(async () => {
                      // The first line stays the ask, as the task's title.
                      await api.queue.add(
                        project,
                        `${answer.ask}\n\nMake the change this is about, rather than only answering it.`,
                        queue?.doers[0],
                      );
                      onAnswer(undefined);
                    })
                  }
                >
                  Make this change
                </Button>
              </div>
            )}
          </>
        ) : (
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            That answer isn't here any more.
          </p>
        )}
      </div>
    );
  }

  if (taskId) {
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={() => onOpen(undefined)}
          className="text-sm text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
        >
          ← All tasks
        </button>
        {open ? (
          <ItemCard key={open.id} item={open} />
        ) : (
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            That task isn't in the list any more.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {queue?.paused && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-200"
        >
          <span className="min-w-0 flex-1">
            {queue.pauseNote
              ? `${queue.pauseNote} Resume to go on with a fresh count.`
              : "The queue is paused: no new task starts."}
          </span>
          <Button className="h-8" onClick={() => void run(api.queue.resume)}>
            Resume
          </Button>
        </div>
      )}
      <Problem error={error} />
      <ProjectBox
        project={project}
        doers={queueOn ? (queue?.doers ?? []) : []}
        models={models}
        startReview={queue?.settings[project]?.review ?? "auto"}
        reviewer={
          models.length === 1 || queue?.settings[project]?.reviewer === "same"
            ? "The same AI, in a fresh session,"
            : "The other AI"
        }
        onError={(e) => setError(e)}
        onAdded={(item) => setAdded(item.id)}
      />
      {justAdded && (
        <p role="status" className="-mt-3 text-sm text-zinc-500 dark:text-zinc-400">
          Added “{justAdded.ask.split("\n")[0]}”.{" "}
          <button
            type="button"
            onClick={() => {
              setAdded(undefined);
              onOpen(justAdded.id);
            }}
            className="font-medium text-zinc-900 underline underline-offset-2 dark:text-zinc-100"
          >
            Open it
          </button>{" "}
          to edit it or add more.
        </p>
      )}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
        <div className="min-w-0 space-y-6">
          {!queueOn ? (
            <p className="rounded-xl border border-dashed border-zinc-300 px-4 py-5 text-sm text-zinc-500 dark:border-zinc-700 dark:text-zinc-400">
              Coding tasks are off: they need Claude Code or Codex signed in on this computer. You
              can still ask about the code. Settings says how to turn them on.
            </p>
          ) : !queue ? (
            <p className="text-sm text-zinc-500 dark:text-zinc-400">Loading the tasks…</p>
          ) : items.length === 0 ? (
            <p className="py-8 text-center text-sm text-zinc-500 dark:text-zinc-400">
              Describe a change and it becomes a task; tasks run one after another.
            </p>
          ) : (
            GROUPS.map(({ title, has }) => {
              const group = items.filter(has);
              if (group.length === 0) return null;
              return (
                <section key={title} aria-label={title} className="space-y-1">
                  <h2 className="px-1 pb-1 text-sm font-medium text-zinc-500 dark:text-zinc-400">
                    {title} <span className="tabular-nums">· {group.length}</span>
                  </h2>
                  <ul className="divide-y divide-zinc-200 overflow-hidden rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
                    {group.map((item) => (
                      <li key={item.id}>
                        <TaskRow
                          item={item}
                          onOpen={() => onOpen(item.id)}
                          run={run}
                          onError={setError}
                        />
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })
          )}
        </div>
        <Answers chats={tasks.filter((t) => t.project === project)} onOpen={(id) => onAnswer(id)} />
      </div>
    </div>
  );
}

/** The project's chats, newest first; each opens here, in the project. */
function Answers({ chats, onOpen }: { chats: TaskView[]; onOpen: (id: string) => void }) {
  const [all, setAll] = useState(false);
  const shown = all ? chats : chats.slice(0, 8);
  return (
    <section aria-label="Answers" className="min-w-0 space-y-1">
      <h2 className="px-1 pb-1 text-sm font-medium text-zinc-500 dark:text-zinc-400">
        Answers <span className="tabular-nums">· {chats.length}</span>
      </h2>
      {chats.length === 0 ? (
        <p className="rounded-xl border border-zinc-200 px-4 py-5 text-sm text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
          Ask about the project and the answer shows here.
        </p>
      ) : (
        <ul className="divide-y divide-zinc-200 overflow-hidden rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
          {shown.map((chat) => (
            <li key={chat.id}>
              <button
                type="button"
                onClick={() => onOpen(chat.id)}
                className="flex w-full items-center gap-2 px-3 py-2.5 text-left hover:bg-zinc-50 dark:hover:bg-zinc-900"
              >
                <span className="min-w-0 flex-1 truncate text-sm">{taskTitle(chat)}</span>
                <StatusBadge status={chat.status} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {chats.length > shown.length && (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="px-1 text-sm text-zinc-500 underline-offset-2 hover:underline dark:text-zinc-400"
        >
          Show all {chats.length}
        </button>
      )}
    </section>
  );
}

/** What a row says under its title: the one thing to know about where the task is. */
function rowLine(item: QueueItem): string {
  const firstLine = (text: string | undefined) => text?.split("\n").find(Boolean);
  const same = item.doer === item.reviewer;
  if (item.status === "ready" && item.noReview) {
    return item.attempts.at(-1)?.tests
      ? "Tests passed; not reviewed, as you chose"
      : "Not checked: no tests set, and you chose no review";
  }
  const last = item.attempts.at(-1);
  if (item.status === "ready" && last && !last.verdict && last.reviewNote) return last.reviewNote;
  if (item.status === "ready")
    return `Tests and ${vendorName[item.reviewer]}'s ${same ? "same-AI " : ""}review passed`;
  if (item.status === "parked" || item.status === "blocked")
    return queueReason(item) ?? firstLine(item.note) ?? "It stopped: open it to see why";
  if (item.status === "editing") return `${vendorName[item.doer]} is editing`;
  if (item.status === "testing") return "Running the tests";
  if (item.status === "reviewing")
    return `${vendorName[item.reviewer]} is reviewing the change${same ? " in a fresh session" : ""}`;
  // Why it hasn't started, when it waits for a free place.
  if (item.status === "queued" && item.note?.startsWith("Waiting:")) return item.note;
  if (item.status === "queued" && item.noReview)
    return `${vendorName[item.doer]} edits; no review, only the tests`;
  if (item.status === "queued")
    return same
      ? `${vendorName[item.doer]} edits, then reviews it in a fresh session`
      : `${vendorName[item.doer]} edits, ${vendorName[item.reviewer]} reviews`;
  if (item.status === "merged")
    return `Merged into ${item.base?.branch ?? "its branch"}, not pushed`;
  if (item.status === "pushed") return "Merged and pushed";
  return firstLine(item.note) ?? "Cancelled";
}

function TaskRow({
  item,
  onOpen,
  run,
  onError,
}: {
  item: QueueItem;
  onOpen: () => void;
  run: Run;
  onError: (error: string | undefined) => void;
}) {
  const title = item.ask.split("\n")[0];
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-white px-3 py-2.5 hover:bg-zinc-50 dark:bg-zinc-950 dark:hover:bg-zinc-900">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-[1_1_20rem] items-center gap-3 text-left focus-visible:outline-2 focus-visible:outline-sky-500"
      >
        <span
          className={`w-28 shrink-0 rounded-full px-2 py-0.5 text-center text-xs font-medium whitespace-nowrap ${pill(item)}`}
        >
          {RUNNING.has(item.status) && (
            <span
              aria-hidden
              className="mr-1.5 inline-block size-1.5 animate-pulse rounded-full bg-current align-middle motion-reduce:animate-none"
            />
          )}
          {statusWord(item)}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{title}</span>
          <span className="line-clamp-3 text-xs text-zinc-500 dark:text-zinc-400">
            {rowLine(item)}
          </span>
        </span>
      </button>
      <div className="ml-auto flex shrink-0 gap-2">
        {item.status === "ready" && (
          <Button
            variant="primary"
            className="h-8 shrink-0"
            onClick={() => void run(() => api.queue.act(item.id, "merge"))}
          >
            Merge
          </Button>
        )}
        <QueueFixButton item={item} onError={onError} />
        {(needsYou(item) || answered(item)) && <RemoveButton item={item} onError={onError} />}
      </div>
    </div>
  );
}

/** Pause and resume the whole queue, with how much it spent since it was last resumed. */
export function QueueControls() {
  const queue = useStore((s) => s.queue);
  const [error, run] = useRun();
  if (!queue) return null;
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <QueueState queue={queue} />
        <Button
          className="ml-auto h-8"
          onClick={() => void run(queue.paused ? api.queue.resume : api.queue.pause)}
        >
          {queue.paused ? "Resume queue" : "Pause queue"}
        </Button>
      </div>
      <Spend queue={queue} />
      <Problem error={error} />
    </div>
  );
}

function QueueState({ queue }: { queue: Queue }) {
  const working = queue.items.some((item) => RUNNING.has(item.status));
  const [label, className] = queue.paused
    ? ["Paused", "bg-amber-500/15 text-amber-800 dark:text-amber-300"]
    : working
      ? ["Running", "bg-sky-500/10 text-sky-700 dark:text-sky-300"]
      : ["Idle", "bg-zinc-500/10 text-zinc-600 dark:text-zinc-400"];
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${className}`}>{label}</span>
  );
}

function Spend({ queue }: { queue: Queue }) {
  const share = Math.min(1, queue.runTokens / queue.limits.runTokens);
  return (
    <div className="flex items-center gap-2" title="Tokens spent since the queue was last resumed">
      <div
        aria-hidden
        className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
      >
        <div
          className={`h-full rounded-full ${share > 0.9 ? "bg-rose-500" : "bg-zinc-500 dark:bg-zinc-400"}`}
          style={{ width: `${share * 100}%` }}
        />
      </div>
      <span className="text-xs text-zinc-500 tabular-nums dark:text-zinc-400">
        {tokens(queue.runTokens)} / {tokens(queue.limits.runTokens)}
        <span className="sr-only"> tokens spent since the queue was resumed</span>
      </span>
    </div>
  );
}

/** The commands that get a fresh task folder ready and test each change. */
export function ProjectSettings({
  project,
  models,
}: {
  project: string;
  /** The AIs set up; with one, it reviews its own changes. */
  models?: readonly Vendor[] | undefined;
}) {
  const settings = useStore((s) => s.queue?.settings);
  const [error, , onError] = useRun();
  const saved = settings?.[project] ?? {};
  const [test, setTest] = useState(saved.test ?? "");
  const [setup, setSetup] = useState(saved.setup ?? "");
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  // Only a change to what's saved resets the fields, so other queue news can't wipe typing.
  useEffect(() => {
    setTest(saved.test ?? "");
    setSetup(saved.setup ?? "");
  }, [saved.test, saved.setup]);
  const changed = test.trim() !== (saved.test ?? "") || setup.trim() !== (saved.setup ?? "");
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setState("saving");
    try {
      await api.queue.settings(project, {
        test,
        setup,
        ...(saved.review ? { review: saved.review } : {}),
        ...(saved.reviewer ? { reviewer: saved.reviewer } : {}),
      });
      setState("saved");
    } catch (error) {
      setState("idle");
      onError(error instanceof Error ? error.message : "Couldn't save the commands");
    }
  };
  const field =
    "w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-900";
  return (
    <>
      <ReviewChoice project={project} saved={saved} models={models} />
      <section aria-label="Test and setup commands" className="space-y-3">
        <h2 className="text-sm font-medium">Test and setup commands</h2>
        {!saved.test && (
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            No tests set, so only the other model's review checks a task.
          </p>
        )}
        <Problem error={error} />
        <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-sm">
            <span className="font-medium">Test command</span>
            <input
              value={test}
              onChange={(e) => setTest(e.target.value)}
              placeholder="pnpm test"
              className={field}
            />
          </label>
          <label className="space-y-1 text-sm">
            <span className="font-medium">Setup for a fresh folder</span>
            <input
              value={setup}
              onChange={(e) => setSetup(e.target.value)}
              placeholder="pnpm install"
              className={field}
            />
          </label>
          <p className="text-xs text-zinc-500 sm:col-span-2 dark:text-zinc-400">
            Both run without asking, in each task's own folder, and the agent may run them too. Set
            only commands you trust there.
          </p>
          <div className="flex items-center gap-3 sm:col-span-2">
            <Button type="submit" variant="primary" disabled={!changed || state === "saving"}>
              {state === "saving" ? "Saving…" : "Save commands"}
            </Button>
            {state === "saved" && !changed && (
              <span role="status" className="text-sm text-emerald-700 dark:text-emerald-300">
                Saved
              </span>
            )}
          </div>
        </form>
      </section>
    </>
  );
}

type When = "auto" | "always" | "none";

const WHEN_HINT: Record<When, string> = {
  auto: "Small changes the tests passed skip the review: up to 20 lines in up to 3 files, or documentation up to 200 lines. Larger changes, changes with no tests, and any that delete a file or touch dependencies, CI, secrets, sign-in, payments or migrations are reviewed. Each task says which, and why.",
  always: "Every change is reviewed, however small, which costs a review's tokens each time.",
  none: "Only the project's tests check a change, which saves the review's tokens, and its tasks say Not reviewed. With no test command, nothing checks a change before you merge it.",
};

const select =
  "rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900";

/** When this project's changes are reviewed, and by which AI. */
function ReviewChoice({
  project,
  saved,
  models = ["anthropic", "openai"],
}: {
  project: string;
  saved: ProjectSettingsType;
  models?: readonly Vendor[] | undefined;
}) {
  const [error, , onError] = useRun();
  const [saving, setSaving] = useState(false);
  const only = models.length === 1 ? models[0] : undefined;
  const when: When = saved.review ?? "auto";
  const who = only || saved.reviewer === "same" ? "same" : "other";
  const save = async (next: { review: When; reviewer: "other" | "same" }) => {
    setSaving(true);
    try {
      await api.queue.settings(project, {
        ...(saved.test ? { test: saved.test } : {}),
        ...(saved.setup ? { setup: saved.setup } : {}),
        ...next,
      });
    } catch (failure) {
      onError(failure instanceof Error ? failure.message : "Couldn't save who reviews");
    } finally {
      setSaving(false);
    }
  };
  const hint = "text-sm text-zinc-500 dark:text-zinc-400";
  return (
    <section aria-label="Who reviews changes" className="space-y-2">
      <h2 className="text-sm font-medium">Review of changes</h2>
      <Problem error={error} />
      <div className="flex flex-wrap gap-2">
        <select
          aria-label="When to review"
          value={when}
          disabled={saving}
          onChange={(e) => void save({ review: e.target.value as When, reviewer: who })}
          className={select}
        >
          <option value="auto">Auto (recommended)</option>
          <option value="always">Every change</option>
          <option value="none">No review, only the tests</option>
        </select>
        {!only && when !== "none" && (
          <select
            aria-label="Reviewed by"
            value={who}
            disabled={saving}
            onChange={(e) =>
              void save({ review: when, reviewer: e.target.value as "other" | "same" })
            }
            className={select}
          >
            <option value="other">By the other AI (recommended)</option>
            <option value="same">By the same AI, in a fresh session</option>
          </select>
        )}
      </div>
      <p className={hint}>{WHEN_HINT[when]}</p>
      {when !== "none" && (
        <p className={hint}>
          {only
            ? `Only ${vendorName[only]} is set up, so ${vendorName[only]} reviews its own work, in a fresh session. Set up ${vendorName[only === "anthropic" ? "openai" : "anthropic"]} too to have each AI check the other.`
            : who === "same"
              ? "The AI that made a change reviews it in a fresh session, from the diff and test results, not its own account. It catches less than a second AI, and its tasks say Same-AI review."
              : "Claude's changes go to GPT and GPT's to Claude, so each is checked by a different model."}
        </p>
      )}
      <p className={hint}>
        Answers to questions aren't reviewed, to save tokens; Double-check on an answer asks for one
        review.
      </p>
    </section>
  );
}

function Stages({ status }: { status: QueueStatus }) {
  const at = STEPS.findIndex((step) => step.status === status);
  if (at === -1) return null;
  return (
    <ol aria-label="Progress" className="flex items-center gap-1.5">
      {STEPS.map((step, i) => {
        const done = i < at;
        const now = i === at;
        return (
          <li
            key={step.status}
            className={`flex items-center gap-1.5 ${now ? "" : "hidden sm:flex"}`}
            aria-current={now ? "step" : undefined}
          >
            <span
              aria-hidden
              className={`size-2 rounded-full ${now ? (RUNNING.has(status) ? "animate-pulse bg-sky-500 motion-reduce:animate-none" : "bg-emerald-500") : done ? "bg-emerald-500/60" : "bg-zinc-300 dark:bg-zinc-700"}`}
            />
            <span className={`text-xs ${now ? "font-medium" : "text-zinc-500 dark:text-zinc-400"}`}>
              {step.label}
            </span>
            {i < STEPS.length - 1 && (
              <span aria-hidden className="hidden h-px w-3 bg-zinc-300 sm:block dark:bg-zinc-700" />
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** One task opened: its progress, checks, changes and every action it allows. */
function ItemCard({ item }: { item: QueueItem }) {
  const [diffOpen, setDiffOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, run, onError] = useRun();
  // Once it starts, it can't be rewritten: the box below takes additions instead.
  const rewriting = editing && canEdit(item);
  const [uncommitted, setUncommitted] = useState(0);
  const last = item.attempts.at(-1);
  const badge = BADGES[item.status];
  // Files the agent left in the task's folder without committing, read again as the task moves.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `updatedAt` is the trigger
  useEffect(() => {
    if (!item.folder) return;
    let live = true;
    api.queue
      .git()
      .then((git) => live && setUncommitted(git.items[item.id]?.uncommitted ?? 0))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [item.id, item.folder, item.updatedAt]);
  const [title, ...rest] = item.ask.split("\n");
  const act = (action: "cancel" | "retry" | "merge" | "up" | "down") => () =>
    void run(() => api.queue.act(item.id, action));
  const waiting = item.status === "queued" || item.status === "blocked";
  const hasChange = (item.change?.files ?? 0) > 0;
  // A question that went to the queue: its reply is the answer, so show it as one.
  const isAnswer = answered(item) && Boolean(last?.summary);

  return (
    <article className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          {rewriting ? (
            <EditAsk item={item} onDone={() => setEditing(false)} />
          ) : (
            <>
              <h2 className="text-lg font-semibold tracking-tight break-words">{title}</h2>
              {rest.length > 0 && (
                <p className="line-clamp-2 text-sm text-zinc-500 dark:text-zinc-400">
                  {rest.join(" ")}
                </p>
              )}
            </>
          )}
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500 dark:text-zinc-400">
            <span className="inline-flex items-center gap-1.5">
              <VendorDot vendor={item.doer} /> {vendorName[item.doer]} edits
            </span>
            {item.noReview ||
            (last && !last.verdict && last.reviewNote?.startsWith("Review skipped")) ? (
              <NoReviewBadge {...(last?.reviewNote ? { note: last.reviewNote } : {})} />
            ) : (
              <>
                <span className="inline-flex items-center gap-1.5">
                  <VendorDot vendor={item.reviewer} /> {vendorName[item.reviewer]} reviews
                  {item.doer === item.reviewer && " in a fresh session"}
                </span>
                {item.doer === item.reviewer && <SameAiBadge />}
              </>
            )}
            {item.attempts.length > 1 && <span>Sent back once</span>}
            {item.usage.inputTokens + item.usage.outputTokens > 0 && (
              <span className="tabular-nums">
                {tokens(item.usage.inputTokens + item.usage.outputTokens)} tokens
              </span>
            )}
          </p>
        </div>
        {badge && (
          <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${badge}`}>
            {statusWord(item)}
          </span>
        )}
      </div>

      <Stages status={item.status} />
      <Added item={item} />

      {(hasChange || uncommitted > 0 || item.sensitive.length > 0) && (
        <div className="flex flex-wrap items-center gap-2">
          {item.change && hasChange && (
            <Chip>
              {count(item.change.files, "file")} ·{" "}
              <span className="text-emerald-700 dark:text-emerald-400">+{item.change.added}</span>{" "}
              <span className="text-rose-700 dark:text-rose-400">−{item.change.removed}</span>
            </Chip>
          )}
          {uncommitted > 0 && (
            <Chip tone="amber">{count(uncommitted, "file")} not committed yet</Chip>
          )}
          {item.sensitive.length > 0 && (
            <Chip tone="amber">
              Look closely: {item.sensitive.slice(0, 3).join(", ")}
              {item.sensitive.length > 3 ? ` and ${item.sensitive.length - 3} more` : ""}
            </Chip>
          )}
        </div>
      )}

      {isAnswer ? (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          It answered in words and changed no code. Its answer:
        </p>
      ) : (
        item.note && (
          <p
            role={item.status === "parked" || item.status === "blocked" ? "alert" : undefined}
            className="text-sm whitespace-pre-wrap text-zinc-700 dark:text-zinc-300"
          >
            {item.note}
          </p>
        )
      )}

      {item.status === "queued" && item.note?.startsWith("Waiting:") && <MorePlaces />}

      {item.status === "blocked" && item.wait?.kind === "uncommitted" && (
        <UncommittedFiles count={item.wait.count} files={item.wait.files} />
      )}

      {last && <AttemptSummary attempt={last} />}

      {!isAnswer && item.status !== "merged" && item.status !== "pushed" && (
        <TellMore item={item} />
      )}

      <div hidden={rewriting} className="flex flex-wrap items-center gap-2">
        {item.status === "ready" && (
          <Button variant="primary" onClick={act("merge")}>
            Merge into {item.base?.branch ?? "its branch"}
          </Button>
        )}
        {hasChange && (
          <Button aria-expanded={diffOpen} onClick={() => setDiffOpen(!diffOpen)}>
            {diffOpen ? "Hide changes" : "Show changes"}
          </Button>
        )}
        {canEdit(item) && <Button onClick={() => setEditing(true)}>Edit</Button>}
        {waiting && (
          <>
            <Button aria-label="Move up" onClick={act("up")}>
              ↑
            </Button>
            <Button aria-label="Move down" onClick={act("down")}>
              ↓
            </Button>
          </>
        )}
        <QueueFixButton item={item} onError={onError} primary />
        {item.status === "blocked" && item.wait?.kind === "uncommitted" && (
          <Button onClick={act("retry")}>Check again</Button>
        )}
        {(waiting || RUNNING.has(item.status)) && <Button onClick={act("cancel")}>Cancel</Button>}
        {(item.status === "cancelled" ||
          (item.status === "parked" && item.stop === "no-changes" && !isAnswer)) && (
          <Button onClick={act("retry")}>Start over</Button>
        )}
        {!waiting &&
          !RUNNING.has(item.status) &&
          (isAnswer ? (
            <RemoveButton item={item} onError={onError} />
          ) : item.status === "merged" || item.status === "pushed" ? (
            <Button onClick={() => void run(() => api.queue.discard(item.id))}>
              Remove from list
            </Button>
          ) : (
            <DiscardButton onDiscard={() => void run(() => api.queue.discard(item.id))} />
          ))}
      </div>

      <Problem error={error} />
      {diffOpen && <Diff id={item.id} />}
    </article>
  );
}

/** Discarding deletes the task's folder and branch, so it takes a second press. */
function DiscardButton({ onDiscard }: { onDiscard: () => void }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  return (
    <Button variant="danger" onClick={() => (armed ? onDiscard() : setArmed(true))}>
      {armed ? "Delete its folder and branch?" : "Discard"}
    </Button>
  );
}

/** For a task waiting for a place: the one setting that lets more run together. */
function MorePlaces() {
  const queue = useStore((s) => s.queue);
  if (!queue || queue.paused || queue.atOnce >= queue.maxAtOnce) return null;
  return (
    <p className="text-sm text-zinc-600 dark:text-zinc-300">
      {queue.atOnce} run at once now.{" "}
      <button
        type="button"
        onClick={() => navigate({ page: "settings" })}
        className="font-medium underline underline-offset-2"
      >
        Run more at once
      </button>{" "}
      in Settings, up to {queue.maxAtOnce}. More finish sooner but use your plan's limits faster.
    </p>
  );
}

function AttemptSummary({ attempt }: { attempt: QueueItem["attempts"][number] }) {
  const issues =
    attempt.verdict && attempt.verdict.verdict !== "pass" ? attempt.verdict.issues : [];
  return (
    <div className="space-y-2 rounded-lg bg-zinc-50 p-3 text-sm dark:bg-zinc-900">
      <div className="flex flex-wrap gap-2">
        {attempt.tests && (
          <Chip tone={attempt.tests.ok ? "green" : "amber"}>
            {attempt.tests.ok ? "Tests passed" : "Tests failed"}
          </Chip>
        )}
        {attempt.verdict && (
          <Chip tone={attempt.verdict.verdict === "pass" ? "green" : "amber"}>
            Review:{" "}
            {attempt.verdict.verdict === "pass"
              ? "passed"
              : attempt.verdict.verdict === "revise"
                ? "asked for changes"
                : "failed"}
          </Chip>
        )}
        {attempt.declined.length > 0 && (
          <Chip tone="amber">{count(attempt.declined.length, "command")} refused</Chip>
        )}
      </div>
      {attempt.reviewNote && (
        <p className="text-zinc-600 dark:text-zinc-400">{attempt.reviewNote}</p>
      )}
      {attempt.summary && (
        <div className="text-zinc-700 [overflow-wrap:anywhere] dark:text-zinc-300">
          <Markdown text={attempt.summary} />
        </div>
      )}
      {issues.length > 0 && (
        <ul className="list-disc space-y-1 pl-5 text-zinc-700 dark:text-zinc-300">
          {issues.map((issue) => (
            <li key={`${issue.claim}:${issue.problem}`}>
              <span className="font-medium">{issue.claim}:</span> {issue.problem}
            </li>
          ))}
        </ul>
      )}
      {attempt.tests && !attempt.tests.ok && (
        <details>
          <summary className="cursor-pointer text-zinc-600 dark:text-zinc-400">Test output</summary>
          <pre className="mt-2 max-h-64 overflow-auto rounded-md bg-zinc-950 p-3 text-xs text-zinc-100">
            {attempt.tests.output}
          </pre>
        </details>
      )}
    </div>
  );
}

function Diff({ id }: { id: string }) {
  const [diff, setDiff] = useState<{ text: string; cut: boolean }>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    api.queue
      .diff(id)
      .then((d) => live && setDiff(d))
      .catch((e) => live && setError(e instanceof Error ? e.message : "Couldn't load the changes"));
    return () => {
      live = false;
    };
  }, [id]);
  const lines = useMemo(() => diff?.text.split("\n") ?? [], [diff]);
  const shown = lines.slice(0, MAX_LINES);
  if (error)
    return (
      <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">
        {error}
      </p>
    );
  if (!diff)
    return <p className="text-sm text-zinc-500 dark:text-zinc-400">Loading the changes…</p>;
  return (
    <section
      aria-label="Changes"
      className="overflow-hidden rounded-lg border border-zinc-200 dark:border-zinc-800"
    >
      <pre className="max-h-[28rem] overflow-auto bg-zinc-950 py-2 text-xs leading-5 text-zinc-200">
        {shown.map((line, i) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity of their own
            key={i}
            className={`px-3 ${line.startsWith("+") && !line.startsWith("+++") ? "bg-emerald-500/15 text-emerald-200" : line.startsWith("-") && !line.startsWith("---") ? "bg-rose-500/15 text-rose-200" : line.startsWith("@@") ? "text-sky-300" : line.startsWith("diff ") ? "mt-2 font-semibold text-zinc-100" : ""}`}
          >
            {line || " "}
          </div>
        ))}
      </pre>
      {(diff.cut || lines.length > MAX_LINES) && (
        <p className="px-3 py-2 text-xs text-zinc-500 dark:text-zinc-400">
          Cut here: the change is longer. Open the task's branch to see all of it.
        </p>
      )}
    </section>
  );
}

/** The files that keep a task waiting, and what starting from the last commit leaves out. */
function UncommittedFiles({ count, files }: { count: number; files: string[] }) {
  return (
    <div className="space-y-2 rounded-lg bg-amber-500/10 p-3 text-sm">
      <p>{count === 1 ? "This file isn't committed:" : `These ${count} files aren't committed:`}</p>
      <ul className="space-y-0.5 font-mono text-xs break-all">
        {files.map((file) => (
          <li key={file}>{file}</li>
        ))}
        {count > files.length && <li>and {count - files.length} more</li>}
      </ul>
      <p className="text-zinc-600 dark:text-zinc-400">
        Use last commit starts the task without {count === 1 ? "it" : "them"}, and leaves{" "}
        {count === 1 ? "it" : "them"} as {count === 1 ? "it is" : "they are"}. Merging the task
        later still needs {count === 1 ? "it" : "them"} committed or stashed.
      </p>
    </div>
  );
}
