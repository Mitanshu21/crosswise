import { Component, lazy, type ReactNode, Suspense, useEffect, useMemo, useState } from "react";
import { api, type ProcessView } from "../api";
import { useStore } from "../hooks";
import { Button, taskTitle } from "./ui";

const XTerm = lazy(() => import("./XTerm"));

/** Shows `fallback` when the terminal can't load or start, such as after a redeploy. */
class TerminalBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

const folderName = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;

function outcome(p: ProcessView): string {
  if (p.status === "running") return "Running";
  if (p.signal) return `Stopped (${p.signal})`;
  return p.exitCode === 0 ? "Done" : `Failed (${p.exitCode})`;
}

function StatusDot({ process: p }: { process: ProcessView }) {
  const color =
    p.status === "running"
      ? "animate-pulse bg-emerald-500"
      : p.exitCode === 0 && !p.signal
        ? "bg-zinc-400"
        : "bg-rose-500";
  return <span aria-hidden className={`size-2 shrink-0 rounded-full ${color}`} />;
}

/** Every command an agent ran, with its live output in a terminal. */
export function TerminalView({
  onOpenTask,
  show,
}: {
  onOpenTask: (taskId: string) => void;
  /** Keeps only some commands, such as those of one project. */
  show?: (process: ProcessView) => boolean;
}) {
  const all = useStore((s) => s.processes);
  const processes = useMemo(() => (show ? all.filter(show) : all), [all, show]);
  const tasks = useStore((s) => s.tasks);
  const queued = useStore((s) => s.queue?.items);
  const [picked, setPicked] = useState<string>();
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string>();
  const current = processes.find((p) => p.id === picked) ?? processes[0];
  // Stays on what's shown when a new command starts and sorts above it.
  useEffect(() => {
    if (current && current.id !== picked) setPicked(current.id);
  }, [current, picked]);

  if (processes.length === 0) {
    return (
      <div className="mx-auto mt-24 max-w-md text-center">
        <h1 className="text-lg font-semibold tracking-tight">No commands yet</h1>
        <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
          When an agent runs a command after your approval, its output shows here as it happens.
        </p>
      </div>
    );
  }

  async function stop(id: string) {
    setStopping((s) => new Set(s).add(id));
    setError(undefined);
    try {
      await api.stopProcess(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't stop it");
    } finally {
      setStopping((s) => {
        const next = new Set(s);
        next.delete(id);
        return next;
      });
    }
  }

  // A queued task's folder is named by its id, so its own title says more.
  const queuedTitle = ({ taskId }: ProcessView) =>
    queued?.find((i) => i.id === taskId)?.ask.split("\n")[0];
  const chat = current?.taskId ? tasks.find((t) => t.id === current.taskId) : undefined;
  const by = chat ? taskTitle(chat) : current && queuedTitle(current);
  const plain = (
    <p className="p-4 text-sm text-zinc-400">
      The terminal couldn't load. Reload the page to try again.
    </p>
  );

  return (
    // On a phone the list gets its own height: a scrolling row would otherwise shrink to nothing.
    <div className="mx-auto grid h-full max-w-6xl grid-rows-[max-content_1fr] gap-4 md:grid-cols-[260px_1fr] md:grid-rows-none">
      <ul aria-label="Commands" className="max-h-44 space-y-1 overflow-y-auto md:max-h-full">
        {processes.map((p) => (
          <li key={p.id}>
            <button
              type="button"
              aria-current={p.id === current?.id}
              onClick={() => {
                setPicked(p.id);
                setError(undefined);
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left hover:bg-zinc-100 aria-current:bg-zinc-200/70 dark:hover:bg-zinc-800/70 dark:aria-current:bg-zinc-800"
            >
              <StatusDot process={p} />
              <span className="min-w-0 flex-1">
                <code className="block truncate font-mono text-[13px]">{p.command}</code>
                <span className="block truncate text-xs text-zinc-500 dark:text-zinc-400">
                  {outcome(p)} · {queuedTitle(p) ?? folderName(p.cwd)}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {current && (
        <section
          aria-label="Output"
          className="flex min-h-96 min-w-0 flex-col gap-3 md:min-h-[60vh]"
        >
          <header className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <code className="min-w-0 flex-1 truncate font-mono text-sm" title={current.command}>
              {current.command}
            </code>
            {current.status === "running" && (
              <Button
                variant="danger"
                className="h-8"
                disabled={stopping.has(current.id)}
                onClick={() => void stop(current.id)}
              >
                {stopping.has(current.id) ? "Stopping…" : "Stop"}
              </Button>
            )}
            <div className="flex w-full gap-2 text-xs text-zinc-500 dark:text-zinc-400">
              {/* First, as a queued task's long folder path would push it out of view. */}
              {current.taskId && by && (
                <button
                  type="button"
                  className="max-w-[60%] shrink-0 truncate underline underline-offset-2"
                  onClick={() => onOpenTask(current.taskId as string)}
                >
                  {by}
                </button>
              )}
              <p className="min-w-0 truncate" title={current.cwd}>
                {outcome(current)} in {current.cwd}
              </p>
            </div>
          </header>
          {error && (
            <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
              {error}
            </p>
          )}
          <div className="min-h-0 flex-1 overflow-hidden rounded-xl bg-zinc-950 p-2">
            <TerminalBoundary key={current.id} fallback={plain}>
              <Suspense fallback={<p className="p-4 text-sm text-zinc-400">Opening terminal…</p>}>
                <XTerm key={current.id} processId={current.id} />
              </Suspense>
            </TerminalBoundary>
          </div>
        </section>
      )}
    </div>
  );
}
