import { type FormEvent, lazy, Suspense, useContext, useEffect, useState } from "react";
import { api, type Features, onTailnetAddress, previewOrigin, saveToken } from "./api";
import { CommandRulesPanel } from "./components/CommandRulesPanel";
import { Composer } from "./components/Composer";
import { LiveAgents } from "./components/LiveAgents";
import { LiveView } from "./components/LiveView";
import { NotesPanel } from "./components/NotesPanel";
import { PreviewView } from "./components/PreviewView";
import { TailnetHint } from "./components/TailnetHint";
import { TaskDetail } from "./components/TaskDetail";
import { TaskList } from "./components/TaskList";
import { TerminalView } from "./components/TerminalView";
import { Button, taskTitle } from "./components/ui";
import { ReconnectContext, useDispatch, useStore } from "./hooks";
import type { TaskView } from "./types";

// Loaded when first opened, so the first page stays small.
const QueueView = lazy(() =>
  import("./components/QueueView").then(
    (m) => ({ default: m.QueueView }),
    () => ({
      default: () => (
        <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">
          Couldn't load the queue. Reload the page to try again.
        </p>
      ),
    }),
  ),
);

export function App() {
  const tasks = useStore((s) => s.tasks);
  const connected = useStore((s) => s.connected);
  const authRequired = useStore((s) => s.authRequired);
  const forbidden = useStore((s) => s.forbidden);
  const waiting = useStore((s) => s.approvals.length);
  const dispatch = useDispatch();
  const [selected, setSelected] = useState<string>();
  const [view, setView] = useState<"task" | "live" | "queue" | "terminal" | "preview" | "notes">(
    "task",
  );
  const [notesOpened, setNotesOpened] = useState(false);
  const [features, setFeatures] = useState<Features>();
  const [briefing, setBriefing] = useState(false);
  const [briefError, setBriefError] = useState<string>();

  // What this server can do, read again on each reconnect since its settings may have changed.
  useEffect(() => {
    if (!connected) return;
    let live = true;
    api
      .health()
      .then((health) => {
        if (live) setFeatures(health.features);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [connected]);

  async function briefNow() {
    setBriefing(true);
    setBriefError(undefined);
    try {
      onCreated(await api.startBrief());
    } catch (error) {
      setBriefError(error instanceof Error ? error.message : "Couldn't start the brief");
    } finally {
      setBriefing(false);
    }
  }
  const task = tasks.find((t) => t.id === selected) ?? tasks[0];

  useEffect(() => {
    document.title = waiting > 0 ? `(${waiting}) Crosswise` : "Crosswise";
  }, [waiting]);

  const onCreated = (created: TaskView) => {
    // Show it at once rather than waiting for the stream to announce it.
    dispatch({ type: "task", task: created });
    openTask(created.id);
  };
  const queue = useStore((s) => s.queue);
  const openTask = (id: string) => {
    // The live view also shows queued coding tasks, which live in the queue view.
    if (queue?.items.some((item) => item.id === id)) return setView("queue");
    setSelected(id);
    setView("task");
  };
  const viewButton = (
    target: "live" | "queue" | "terminal" | "preview" | "notes",
    label: string,
  ) => (
    <button
      type="button"
      aria-pressed={view === target}
      onClick={() => {
        if (target === "notes") setNotesOpened(true);
        setView(view === target ? "task" : target);
      }}
      className="rounded-lg px-2.5 py-1.5 text-sm font-medium text-zinc-600 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-sky-500 aria-pressed:bg-zinc-900 aria-pressed:text-white dark:text-zinc-300 dark:hover:bg-zinc-800 dark:aria-pressed:bg-white dark:aria-pressed:text-zinc-900"
    >
      {label}
    </button>
  );
  const views = (
    <>
      {viewButton("live", "Live view")}
      {features?.queue && viewButton("queue", "Queue")}
      {features?.projects && viewButton("terminal", "Terminal")}
      {features?.preview && viewButton("preview", "Preview")}
      {viewButton("notes", "Notes")}
    </>
  );

  const live = (
    <span
      role="status"
      title={connected ? "Live" : "Reconnecting"}
      className={`size-2 shrink-0 rounded-full ${connected ? "bg-emerald-500" : "animate-pulse bg-zinc-400"}`}
    >
      <span className="sr-only">{connected ? "Live" : "Reconnecting"}</span>
    </span>
  );

  return (
    <div className="grid h-dvh grid-cols-1 md:grid-cols-[300px_1fr]">
      <aside className="hidden flex-col gap-6 overflow-y-auto border-r border-zinc-200 p-3 md:flex dark:border-zinc-800">
        <div className="flex items-center gap-2 px-3 pt-2">
          <span className="text-base font-semibold tracking-tight">Crosswise</span>
          <span className="ml-auto">{live}</span>
        </div>
        <div className="flex gap-1 px-1">{views}</div>
        {features?.github && (
          <div className="space-y-1 px-1">
            <Button disabled={briefing} onClick={() => void briefNow()}>
              {briefing ? "Starting…" : "Brief me now"}
            </Button>
            {features.brief && (
              <p className="px-1.5 text-xs text-zinc-500 dark:text-zinc-400">
                Every day at {features.brief.at} ({features.brief.timeZone})
              </p>
            )}
            {briefError && (
              <p role="alert" className="px-1.5 text-xs text-rose-600 dark:text-rose-400">
                {briefError}
              </p>
            )}
          </div>
        )}
        <LiveAgents />
        <nav aria-label="Tasks">
          <TaskList selected={view === "task" ? task?.id : undefined} onSelect={openTask} />
        </nav>
      </aside>
      <main className="flex min-h-0 flex-col">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-zinc-200 px-4 py-3 md:hidden dark:border-zinc-800">
          <span className="font-semibold tracking-tight">Crosswise</span>
          {live}
          {views}
          {features?.github && (
            <button
              type="button"
              disabled={briefing}
              onClick={() => void briefNow()}
              className="rounded-lg px-2.5 py-1.5 text-sm font-medium text-zinc-600 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-sky-500 disabled:opacity-50 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              {briefing ? "Starting…" : "Brief"}
            </button>
          )}
          {tasks.length > 0 && (
            <select
              aria-label="Task"
              value={task?.id}
              onChange={(e) => openTask(e.target.value)}
              className="w-full truncate rounded-lg sm:ml-auto sm:w-auto sm:max-w-[50%] border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
            >
              {tasks.map((t) => (
                <option key={t.id} value={t.id}>
                  {taskTitle(t)}
                </option>
              ))}
            </select>
          )}
        </header>
        {briefError && (
          <p
            role="alert"
            className="border-b border-zinc-200 px-4 py-2 text-xs text-rose-600 md:hidden dark:border-zinc-800 dark:text-rose-400"
          >
            {briefError}
          </p>
        )}
        {features?.tailnet && !forbidden && !authRequired && (
          <TailnetHint url={features.tailnet.url} ip={features.tailnet.ip} />
        )}
        <div
          className={`min-h-0 flex-1 overflow-y-auto px-4 md:px-10 ${(view === "live" || view === "terminal" || view === "preview") && !forbidden && !authRequired ? "py-4" : "py-8"}`}
        >
          {forbidden ? (
            <p role="alert" className="mx-auto mt-24 max-w-md text-center text-sm">
              The Crosswise server refused this address. Open it on localhost, or add this host name
              to CROSSWISE_ALLOWED_HOSTS on the server.
            </p>
          ) : authRequired ? (
            <TokenPrompt />
          ) : view === "live" ? (
            <LiveView onOpenTask={openTask} />
          ) : view === "queue" && features?.queue ? (
            <Suspense
              fallback={
                <p className="text-sm text-zinc-500 dark:text-zinc-400">Opening the queue…</p>
              }
            >
              <QueueView />
            </Suspense>
          ) : view === "terminal" ? (
            <TerminalView onOpenTask={openTask} />
          ) : view === "preview" && features?.preview ? (
            <PreviewView
              origin={previewOrigin(features.preview)}
              reserved={features.preview.reserved}
            />
          ) : view === "notes" ? null : task ? (
            <TaskDetail key={task.id} task={task} />
          ) : (
            <div className="mx-auto mt-24 max-w-md text-center">
              <h1 className="text-2xl font-semibold tracking-tight">
                Two models, one answer you can trust
              </h1>
              <p className="mt-3 text-zinc-500 dark:text-zinc-400">
                One model does the work and the other checks it. Anything that sends or changes
                something waits for you.
              </p>
            </div>
          )}
          {/* Stays mounted once opened, so leaving the view keeps unsaved edits. */}
          {notesOpened && !forbidden && !authRequired && (
            <div hidden={view !== "notes"}>
              <NotesPanel />
              {features?.projects && (
                <CommandRulesPanel projects={features.projects} active={view === "notes"} />
              )}
            </div>
          )}
        </div>
        {view !== "notes" && view !== "queue" && (
          <div className="mx-auto w-full max-w-3xl px-4 pb-4 md:px-10 md:pb-6">
            <Composer onCreated={onCreated} />
          </div>
        )}
      </main>
    </div>
  );
}

function TokenPrompt() {
  const reconnect = useContext(ReconnectContext);
  const failures = useStore((s) => s.authFailures);
  const [value, setValue] = useState("");
  const [triedAt, setTriedAt] = useState<number>();
  const checking = triedAt !== undefined && failures === triedAt;
  const wrong = triedAt !== undefined && failures > triedAt;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!value.trim() || checking) return;
    saveToken(value);
    setTriedAt(failures);
    reconnect();
  };
  return (
    <form onSubmit={submit} className="mx-auto mt-24 max-w-sm space-y-3">
      <h1 className="text-lg font-semibold">Enter your access token</h1>
      <p className="text-sm text-zinc-500 dark:text-zinc-400">
        This Crosswise server needs the token set in CROSSWISE_TOKEN.{" "}
        {onTailnetAddress()
          ? "On this fallback link it is kept until you close the tab. Use the link only with Tailscale on."
          : "It is saved in this browser only."}
      </p>
      <label htmlFor="token" className="sr-only">
        Access token
      </label>
      <input
        id="token"
        type="password"
        autoComplete="current-password"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
      />
      <Button type="submit" variant="primary" disabled={!value.trim() || checking}>
        {checking ? "Checking…" : "Connect"}
      </Button>
      {wrong && (
        <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
          That token didn't work. Check CROSSWISE_TOKEN on the server.
        </p>
      )}
    </form>
  );
}
