import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { useStore } from "../hooks";
import { ALL_KINDS, pushState, turnOn } from "../notify";
import { folderName, navigate, openChat } from "../routes";
import type { ProjectInfo, TaskView, Vendor } from "../types";
import {
  type InboxEntry,
  inbox,
  projectCounts,
  projectDot,
  projectState,
  queueReason,
  statusWord,
} from "../workspace";
import { describeAction } from "./ApprovalCard";
import { Composer } from "./Composer";
import { QueueFixButton, RemoveButton } from "./QueueFix";
import { Button, relativeTime, StatusBadge, taskTitle } from "./ui";

const heading = "px-1 text-sm font-medium text-zinc-500 dark:text-zinc-400";

/** The start page: what needs you across every project, the projects, and a box to ask. */
export function Home({
  canAddProjects,
  onAddProject,
  onCreated,
  phoneSetUp,
  models,
  push = false,
}: {
  canAddProjects: boolean;
  onAddProject: () => void;
  onCreated: (task: TaskView) => void;
  /** True once Crosswise is shared with the person's phone, when Home stops pointing to the guide. */
  phoneSetUp: boolean;
  /** The AIs set up. */
  models?: Vendor[] | undefined;
  /** True when Crosswise can send notifications. */
  push?: boolean | undefined;
}) {
  const projects = useStore((s) => s.projects);
  const tasks = useStore((s) => s.tasks);
  const recent = tasks.slice(0, 5);
  return (
    <div className="mx-auto max-w-4xl space-y-8 px-4 py-6 md:px-8">
      {models?.length === 0 ? (
        <section
          aria-labelledby="first-ai"
          className="space-y-3 rounded-xl border border-zinc-200 p-5 dark:border-zinc-800"
        >
          <h2 id="first-ai" className="text-base font-semibold">
            Pick the AI Crosswise works with
          </h2>
          <p className="text-sm text-zinc-600 dark:text-zinc-300">
            Use your Claude subscription, your ChatGPT plan, an API key, or both AIs. With both,
            each one checks the other's work.
          </p>
          <Button variant="primary" onClick={() => navigate({ page: "settings" })}>
            Set up your AIs
          </Button>
        </section>
      ) : (
        <Composer onCreated={onCreated} {...(models ? { models } : {})} />
      )}
      {push && <NotifyHint />}
      <Inbox limit={5} />
      {(projects.length > 0 || canAddProjects) && (
        <section aria-label="Projects" className="space-y-2">
          <div className="flex items-center">
            <h2 className={heading}>Projects</h2>
            {canAddProjects && projects.length > 0 && (
              <button
                type="button"
                onClick={onAddProject}
                className="ml-auto text-sm text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
              >
                + Add project
              </button>
            )}
          </div>
          {projects.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-300 p-6 text-center dark:border-zinc-700">
              <p className="text-sm text-zinc-600 dark:text-zinc-300">
                Add a git project and agents can work on it: queue coding tasks, run it, and see
                what changed.
              </p>
              <Button variant="primary" className="mt-3" onClick={onAddProject}>
                Add a project
              </Button>
            </div>
          ) : (
            <ul className="grid gap-3 sm:grid-cols-2">
              {projects.map((project) => (
                <li key={project.folder}>
                  <ProjectCard project={project} />
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {recent.length > 0 && (
        <section aria-label="Recent chats" className="space-y-2">
          <div className="flex items-center">
            <h2 className={heading}>Recent chats</h2>
            <button
              type="button"
              onClick={() => navigate({ page: "chats" })}
              className="ml-auto text-sm text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
            >
              All chats
            </button>
          </div>
          <ul className="divide-y divide-zinc-200 overflow-hidden rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
            {recent.map((task) => (
              <li key={task.id}>
                <button
                  type="button"
                  onClick={() => openChat(task)}
                  className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-zinc-50 dark:hover:bg-zinc-900"
                >
                  <span className="min-w-0 flex-1 truncate text-sm">{taskTitle(task)}</span>
                  <StatusBadge status={task.status} />
                  <span className="hidden w-20 shrink-0 text-right text-xs text-zinc-500 sm:block dark:text-zinc-400">
                    {relativeTime(task.updatedAt)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!phoneSetUp && (
        <button
          type="button"
          onClick={() => navigate({ page: "phone" })}
          className="px-1 text-sm text-zinc-500 underline-offset-2 hover:underline dark:text-zinc-400"
        >
          Use Crosswise on your phone →
        </button>
      )}
    </div>
  );
}

function ProjectCard({ project }: { project: ProjectInfo }) {
  const items = useStore((s) => s.queue?.items);
  const git = useStore((s) => s.projectGit[project.folder]);
  const counts = useMemo(() => projectCounts(items ?? [], project.folder), [items, project.folder]);
  const state = projectState(counts, project.missing);
  const parts = [
    counts.needs > 0 && `${counts.needs} need${counts.needs === 1 ? "s" : ""} you`,
    counts.working > 0 && `${counts.working} working`,
    counts.queued > 0 && `${counts.queued} up next`,
  ].filter(Boolean);
  return (
    <button
      type="button"
      onClick={() => navigate({ page: "project", folder: project.folder, tab: "tasks" })}
      className="flex h-full w-full flex-col gap-2 rounded-xl border border-zinc-200 p-4 text-left transition-colors hover:border-zinc-400 dark:border-zinc-800 dark:hover:border-zinc-600"
    >
      <span className="flex w-full items-center gap-2">
        <span aria-hidden className={`size-2 shrink-0 rounded-full ${projectDot[state]}`} />
        <span className="min-w-0 flex-1 truncate font-medium">{project.name}</span>
        {git?.branch && (
          <span className="max-w-[40%] truncate font-mono text-xs text-zinc-500 dark:text-zinc-400">
            {git.branch}
          </span>
        )}
      </span>
      <span className="text-sm text-zinc-500 dark:text-zinc-400">
        {project.missing
          ? "Folder isn't there now"
          : parts.length > 0
            ? parts.join(" · ")
            : "Nothing running"}
      </span>
    </button>
  );
}

/** What waits on you: approvals in chats, and coding tasks to merge or look at. */
export function Inbox({ limit }: { limit?: number }) {
  const approvals = useStore((s) => s.approvals);
  const queue = useStore((s) => s.queue);
  const tasks = useStore((s) => s.tasks);
  const projects = useStore((s) => s.projects);
  const entries = useMemo(() => inbox({ approvals, queue, tasks }), [approvals, queue, tasks]);
  const [error, setError] = useState<string>();
  const shown = limit ? entries.slice(0, limit) : entries;
  const name = (folder: string) =>
    projects.find((p) => p.folder === folder)?.name ?? folderName(folder);

  return (
    <section aria-label="Needs you" className="space-y-2">
      <div className="flex items-center">
        <h2 className={heading}>
          Needs you{entries.length > 0 && <span className="tabular-nums"> · {entries.length}</span>}
        </h2>
        {limit && entries.length > limit && (
          <button
            type="button"
            onClick={() => navigate({ page: "needs" })}
            className="ml-auto text-sm text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
          >
            See all
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="px-1 text-sm text-rose-700 dark:text-rose-300">
          {error}
        </p>
      )}
      {entries.length === 0 ? (
        <p className="rounded-xl border border-zinc-200 px-4 py-5 text-sm text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
          Nothing needs you right now.
        </p>
      ) : (
        <ul className="divide-y divide-zinc-200 overflow-hidden rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
          {shown.map((entry) => (
            <li key={entry.kind === "approval" ? entry.approval.id : entry.item.id}>
              <InboxRow entry={entry} projectName={name} onError={setError} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function InboxRow({
  entry,
  projectName,
  onError,
}: {
  entry: InboxEntry;
  projectName: (folder: string) => string;
  onError: (error: string | undefined) => void;
}) {
  const [busy, setBusy] = useState(false);
  const tasks = useStore((s) => s.tasks);
  let pill: string;
  let title: string;
  let code = false;
  let line: string;
  let open: () => void;
  if (entry.kind === "approval") {
    const { approval } = entry;
    const action = describeAction(approval.tool, approval.input, approval.standing?.folder);
    pill = "Approve?";
    title = action.code ?? action.title;
    code = Boolean(action.code);
    line = `${action.code ? `${action.title.replace(/\?$/, "")} · ` : ""}${entry.title}`;
    open = () => openChat(tasks.find((t) => t.id === approval.taskId) ?? { id: approval.taskId });
  } else {
    const { item } = entry;
    pill = statusWord(item);
    title = item.ask.split("\n")[0] ?? item.ask;
    const reason = queueReason(item) ?? item.note?.split("\n")[0];
    line = `${projectName(item.project)}${reason ? ` · ${reason}` : ""}`;
    open = () => navigate({ page: "project", folder: item.project, tab: "tasks", task: item.id });
  }
  const merge = async (id: string) => {
    setBusy(true);
    onError(undefined);
    try {
      await api.queue.act(id, "merge");
    } catch (failure) {
      onError(failure instanceof Error ? failure.message : "Couldn't merge");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5 hover:bg-zinc-50 dark:hover:bg-zinc-900">
      <button
        type="button"
        onClick={open}
        className="flex min-w-0 flex-[1_1_20rem] items-center gap-3 text-left focus-visible:outline-2 focus-visible:outline-sky-500"
      >
        <span className="w-28 shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-center text-xs font-medium whitespace-nowrap text-amber-800 dark:text-amber-300">
          {pill}
        </span>
        <span className="min-w-0 flex-1">
          <span
            className={`block truncate text-sm font-medium ${code ? "font-mono text-[13px]" : ""}`}
          >
            {title}
          </span>
          <span className="line-clamp-3 text-xs text-zinc-500 dark:text-zinc-400">{line}</span>
        </span>
      </button>
      {entry.kind === "queue" && (
        <div className="ml-auto flex shrink-0 gap-2">
          <QueueFixButton item={entry.item} onError={onError} />
          <RemoveButton item={entry.item} onError={onError} />
          {entry.item.status === "ready" && (
            <Button
              variant="primary"
              className="h-8 shrink-0"
              disabled={busy}
              onClick={() => void merge(entry.item.id)}
            >
              Merge
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** The whole list of what waits on you. */
export function NeedsYouPage() {
  return (
    <div className="mx-auto max-w-4xl space-y-6 px-4 py-6 md:px-8">
      <h1 className="text-xl font-semibold tracking-tight">Needs you</h1>
      <Inbox />
    </div>
  );
}

const HINT_KEY = "crosswise.notifyHint";

/**
 * Offers notifications once, on a device that can have them and hasn't been asked. The browser's
 * own prompt comes only after the person taps Turn on, so it's never a surprise.
 */
function NotifyHint() {
  const [key, setKey] = useState<string>();
  const [step, setStep] = useState<"ask" | "busy" | "on">("ask");
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (
      localStorage.getItem(HINT_KEY) ||
      !("Notification" in window) ||
      Notification.permission !== "default"
    ) {
      return;
    }
    let live = true;
    api.push
      .get()
      .then(async (found) => {
        if (live && (await pushState(found.devices)).kind === "off") setKey(found.key);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  if (!key) return null;
  const close = () => {
    localStorage.setItem(HINT_KEY, "1");
    setKey(undefined);
  };
  return (
    <section
      aria-label="Notifications"
      className="flex flex-wrap items-center gap-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800"
    >
      <p className="min-w-0 flex-1 text-sm text-zinc-600 dark:text-zinc-300">
        {step === "on"
          ? "Notifications are on for this device. Pick what you hear about in Settings."
          : "Get a notification on this device when a task needs you, is ready, or stopped."}
        {error && (
          <span role="alert" className="block text-rose-600 dark:text-rose-400">
            {error}
          </span>
        )}
      </p>
      {step === "on" ? (
        <Button onClick={close}>OK</Button>
      ) : (
        <>
          <Button
            variant="primary"
            disabled={step === "busy"}
            onClick={async () => {
              setStep("busy");
              setError(undefined);
              try {
                await turnOn(key, ALL_KINDS);
                setStep("on");
              } catch (e) {
                setError(e instanceof Error ? e.message : "That didn't work");
                setStep("ask");
              }
            }}
          >
            {step === "busy" ? "Turning on…" : "Turn on"}
          </Button>
          <Button onClick={close}>Not now</Button>
        </>
      )}
    </section>
  );
}
