import { type FormEvent, type KeyboardEvent, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { useStore } from "../hooks";
import type { QueueView as Queue, QueueGit, QueueItem, QueueStatus, Vendor } from "../types";
import { Button, VendorDot, vendorName } from "./ui";

const STEPS: Array<{ status: QueueStatus; label: string }> = [
  { status: "queued", label: "Queued" },
  { status: "editing", label: "Editing" },
  { status: "testing", label: "Testing" },
  { status: "reviewing", label: "Reviewing" },
  { status: "ready", label: "Ready" },
  { status: "merged", label: "Merged" },
  { status: "pushed", label: "Pushed" },
];

const BADGES: Partial<Record<QueueStatus, { label: string; className: string }>> = {
  blocked: {
    label: "Waiting on you",
    className: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  },
  parked: { label: "Parked", className: "bg-rose-500/10 text-rose-700 dark:text-rose-300" },
  cancelled: { label: "Cancelled", className: "bg-zinc-500/10 text-zinc-600 dark:text-zinc-400" },
};

/** Most diff lines drawn at once, so a huge change can't freeze the page. */
const MAX_LINES = 4000;

const RUNNING = new Set<QueueStatus>(["editing", "testing", "reviewing"]);
const GROUPS: Array<{ title: string; statuses: QueueStatus[] }> = [
  { title: "Working", statuses: ["editing", "testing", "reviewing"] },
  { title: "Needs you", statuses: ["ready", "parked", "blocked"] },
  { title: "Up next", statuses: ["queued"] },
  { title: "Done", statuses: ["merged", "pushed", "cancelled"] },
];

const folderName = (folder: string) => folder.split("/").filter(Boolean).at(-1) ?? folder;
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const tokens = (n: number) =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1)}M`
    : n >= 1000
      ? `${Math.round(n / 1000)}k`
      : String(n);

/** The coding queue: add tasks, watch each move through its checks, and merge what passed. */
export function QueueView() {
  const queue = useStore((s) => s.queue);
  const [project, setProject] = useState<string>();
  const [git, setGit] = useState<QueueGit>();
  const [error, setError] = useState<string>();
  const [pushing, setPushing] = useState(false);
  const [gitRead, setGitRead] = useState(0);
  const current = project && queue?.projects.includes(project) ? project : queue?.projects[0];

  // Git changes outside Crosswise too, so it's read again now and then while this is open.
  const version = `${gitRead}|${queue?.items.map((item) => `${item.id}:${item.updatedAt}`).join() ?? ""}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the trigger
  useEffect(() => {
    let live = true;
    const read = () => {
      if (document.visibilityState !== "visible") return;
      api.queue
        .git()
        .then((status) => live && setGit(status))
        .catch(() => {});
    };
    read();
    const timer = setInterval(read, 10_000);
    document.addEventListener("visibilitychange", read);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [version]);

  if (!queue)
    return <p className="p-4 text-sm text-zinc-500 dark:text-zinc-400">Loading the queue…</p>;
  if (!current) return null;

  const run = async (work: () => Promise<unknown>) => {
    setError(undefined);
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "That didn't work");
    }
  };
  const items = queue.items.filter((item) => item.project === current);
  const projectGit = git?.projects.find((p) => p.folder === current);
  // Pushing makes sense with commits ahead of origin, or a branch origin doesn't have yet.
  const neverPushed = projectGit?.branch && projectGit.unpushed === undefined && projectGit.origin;
  const canPush = neverPushed || (projectGit?.unpushed ?? 0) > 0;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold tracking-tight">Queue</h1>
        <QueueState queue={queue} />
        <div className="ml-auto flex items-center gap-2">
          <Spend queue={queue} />
          <Button onClick={() => void run(queue.paused ? api.queue.resume : api.queue.pause)}>
            {queue.paused ? "Resume" : "Pause"}
          </Button>
        </div>
      </header>
      {queue.pauseNote && (
        <p
          role="status"
          className="rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-200"
        >
          {queue.pauseNote} Resume to go on with a fresh count.
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="rounded-lg bg-rose-500/10 px-3 py-2 text-sm text-rose-700 dark:text-rose-300"
        >
          {error}
        </p>
      )}

      <section
        aria-label="Project"
        className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800"
      >
        <div className="flex flex-wrap items-center gap-2">
          {queue.projects.length > 1 ? (
            <select
              aria-label="Project"
              value={current}
              onChange={(e) => setProject(e.target.value)}
              className="rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-sm font-medium dark:border-zinc-700 dark:bg-zinc-900"
            >
              {queue.projects.map((folder) => (
                <option key={folder} value={folder}>
                  {folderName(folder)}
                </option>
              ))}
            </select>
          ) : (
            <span className="font-medium" title={current}>
              {folderName(current)}
            </span>
          )}
          {projectGit?.branch && <Chip>on {projectGit.branch}</Chip>}
          {projectGit && projectGit.uncommitted > 0 && (
            <Chip tone="amber">{count(projectGit.uncommitted, "uncommitted file")}</Chip>
          )}
          {projectGit?.unpushed !== undefined && (
            <Chip tone={projectGit.unpushed > 0 ? "sky" : "green"}>
              {projectGit.unpushed > 0
                ? `${count(projectGit.unpushed, "commit")} not pushed`
                : "Pushed"}
            </Chip>
          )}
          {neverPushed && <Chip tone="sky">Not on origin yet</Chip>}
          {canPush && (
            <Button
              className="ml-auto"
              disabled={pushing}
              onClick={async () => {
                setPushing(true);
                await run(() => api.queue.push(current));
                setPushing(false);
                setGitRead((n) => n + 1);
              }}
            >
              {pushing ? "Pushing…" : "Push to origin"}
            </Button>
          )}
        </div>
        <Settings key={current} project={current} queue={queue} onError={setError} />
      </section>

      <AddTask project={current} doers={queue.doers} onError={setError} />

      {items.length === 0 ? (
        <p className="py-8 text-center text-sm text-zinc-500 dark:text-zinc-400">
          Add a task and it starts as soon as the one before it is done.
        </p>
      ) : (
        GROUPS.map(({ title, statuses }) => {
          const group = items.filter((item) => statuses.includes(item.status));
          if (group.length === 0) return null;
          return (
            <section key={title} aria-label={title} className="space-y-3">
              <h2 className="text-sm font-medium text-zinc-500 dark:text-zinc-400">
                {title} <span className="tabular-nums">({group.length})</span>
              </h2>
              <ol className="space-y-3">
                {group.map((item) => (
                  <li key={item.id}>
                    <ItemCard item={item} git={git} run={run} />
                  </li>
                ))}
              </ol>
            </section>
          );
        })
      )}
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
    <div
      className="hidden items-center gap-2 sm:flex"
      title="Tokens spent since the queue was last resumed"
    >
      <div
        aria-hidden
        className="h-1.5 w-24 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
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

function Chip({
  children,
  tone = "zinc",
}: {
  children: React.ReactNode;
  tone?: "zinc" | "amber" | "sky" | "green";
}) {
  const tones = {
    zinc: "bg-zinc-500/10 text-zinc-700 dark:text-zinc-300",
    amber: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
    sky: "bg-sky-500/10 text-sky-700 dark:text-sky-300",
    green: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  };
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${tones[tone]}`}
    >
      {children}
    </span>
  );
}

function Settings({
  project,
  queue,
  onError,
}: {
  project: string;
  queue: Queue;
  onError: (e: string) => void;
}) {
  const saved = queue.settings[project] ?? {};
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
      await api.queue.settings(project, { test, setup });
      setState("saved");
    } catch (error) {
      setState("idle");
      onError(error instanceof Error ? error.message : "Couldn't save the commands");
    }
  };
  const field =
    "w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-900";
  return (
    <details className="group">
      <summary className="cursor-pointer text-sm text-zinc-600 select-none hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100">
        Test and setup commands{" "}
        <span className="text-zinc-500 dark:text-zinc-400">
          {saved.test
            ? `· tests: ${saved.test}`
            : "· no tests set, so only the review checks a task"}
        </span>
      </summary>
      <form onSubmit={save} className="mt-3 grid gap-3 sm:grid-cols-2">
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
    </details>
  );
}

function AddTask({
  project,
  doers,
  onError,
}: {
  project: string;
  doers: Vendor[];
  onError: (e: string) => void;
}) {
  const [ask, setAsk] = useState("");
  const [doer, setDoer] = useState<Vendor | "">("");
  const [adding, setAdding] = useState(false);
  const add = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!ask.trim() || adding) return;
    setAdding(true);
    try {
      await api.queue.add(project, ask, doer || undefined);
      setAsk("");
    } catch (error) {
      onError(error instanceof Error ? error.message : "Couldn't add the task");
    } finally {
      setAdding(false);
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void add();
  };
  return (
    <form
      onSubmit={add}
      className="rounded-xl border border-zinc-200 bg-white p-3 shadow-sm focus-within:border-zinc-400 dark:border-zinc-800 dark:bg-zinc-900 dark:focus-within:border-zinc-600"
    >
      <label htmlFor="queue-ask" className="sr-only">
        A coding task for {folderName(project)}
      </label>
      <textarea
        id="queue-ask"
        rows={2}
        value={ask}
        onChange={(e) => setAsk(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={`A coding task for ${folderName(project)}, such as "Add a dark mode toggle to settings"`}
        className="w-full resize-none bg-transparent text-[15px] leading-6 outline-none placeholder:text-zinc-500 dark:placeholder:text-zinc-400"
      />
      <div className="flex items-center gap-2">
        {doers.length > 1 && (
          <select
            aria-label="Who edits"
            value={doer}
            onChange={(e) => setDoer(e.target.value as Vendor | "")}
            className="rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
          >
            <option value="">Take turns</option>
            {doers.map((vendor) => (
              <option key={vendor} value={vendor}>
                {vendorName[vendor]} edits
              </option>
            ))}
          </select>
        )}
        <span className="hidden text-xs text-zinc-500 sm:inline dark:text-zinc-400">
          ⌘/Ctrl + Enter to add
        </span>
        <Button
          type="submit"
          variant="primary"
          className="ml-auto"
          disabled={!ask.trim() || adding}
        >
          {adding ? "Adding…" : "Add to queue"}
        </Button>
      </div>
    </form>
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

function ItemCard({
  item,
  git,
  run,
}: {
  item: QueueItem;
  git: QueueGit | undefined;
  run: (work: () => Promise<unknown>) => Promise<void>;
}) {
  const [diffOpen, setDiffOpen] = useState(false);
  const last = item.attempts.at(-1);
  const badge = BADGES[item.status];
  const uncommitted = git?.items[item.id]?.uncommitted ?? 0;
  const [title, ...rest] = item.ask.split("\n");
  const act = (action: "cancel" | "retry" | "merge" | "up" | "down") => () =>
    void run(() => api.queue.act(item.id, action));
  const waiting = item.status === "queued" || item.status === "blocked";
  const hasChange = (item.change?.files ?? 0) > 0;

  return (
    <article className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="font-medium break-words">{title}</h3>
          {rest.length > 0 && (
            <p className="line-clamp-2 text-sm text-zinc-500 dark:text-zinc-400">
              {rest.join(" ")}
            </p>
          )}
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500 dark:text-zinc-400">
            <span className="inline-flex items-center gap-1.5">
              <VendorDot vendor={item.doer} /> {vendorName[item.doer]} edits
            </span>
            <span className="inline-flex items-center gap-1.5">
              <VendorDot vendor={item.reviewer} /> {vendorName[item.reviewer]} reviews
            </span>
            {item.attempts.length > 1 && <span>Sent back once</span>}
            {item.usage.inputTokens + item.usage.outputTokens > 0 && (
              <span className="tabular-nums">
                {tokens(item.usage.inputTokens + item.usage.outputTokens)} tokens
              </span>
            )}
          </p>
        </div>
        {badge && (
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${badge.className}`}
          >
            {badge.label}
          </span>
        )}
      </div>

      <Stages status={item.status} />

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

      {item.note && (
        <p
          role={item.status === "parked" || item.status === "blocked" ? "alert" : undefined}
          className="text-sm whitespace-pre-wrap text-zinc-700 dark:text-zinc-300"
        >
          {item.note}
        </p>
      )}

      {last && <AttemptSummary attempt={last} />}

      <div className="flex flex-wrap items-center gap-2">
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
        {(waiting || RUNNING.has(item.status)) && <Button onClick={act("cancel")}>Cancel</Button>}
        {(item.status === "parked" || item.status === "cancelled" || item.status === "blocked") && (
          <Button onClick={act("retry")}>Start over</Button>
        )}
        {!waiting &&
          !RUNNING.has(item.status) &&
          (item.status === "merged" || item.status === "pushed" ? (
            <Button onClick={() => void run(() => api.queue.discard(item.id))}>
              Remove from list
            </Button>
          ) : (
            <DiscardButton onDiscard={() => void run(() => api.queue.discard(item.id))} />
          ))}
      </div>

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
      {attempt.summary && (
        <p className="whitespace-pre-wrap text-zinc-700 dark:text-zinc-300">{attempt.summary}</p>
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
