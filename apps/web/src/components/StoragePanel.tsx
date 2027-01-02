import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { folderName } from "../routes";
import type { QueueStorage } from "../types";
import { queueLabel } from "../workspace";
import { Button } from "./ui";

const size = (bytes: number | null) =>
  bytes === null
    ? "size unknown"
    : bytes >= 1024 ** 3
      ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
      : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;

const muted = "text-sm text-zinc-500 dark:text-zinc-400";

/** What each task's folder takes on the disk, with a way to remove the ones nothing needs. */
export function StoragePanel({ active = true }: { active?: boolean }) {
  const [storage, setStorage] = useState<QueueStorage>();
  const [measuring, setMeasuring] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();

  const measure = useCallback(async () => {
    setMeasuring(true);
    setError(undefined);
    try {
      setStorage(await api.queue.storage());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't measure the folders");
    } finally {
      setMeasuring(false);
    }
  }, []);
  useEffect(() => {
    if (active) void measure();
  }, [active, measure]);

  async function remove(key: string, work: () => Promise<unknown>) {
    setBusy(key);
    setError(undefined);
    try {
      await work();
      await measure();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't remove it");
    } finally {
      setBusy(undefined);
    }
  }

  const total = storage
    ? [...storage.folders, ...storage.leftover].reduce((sum, f) => sum + (f.bytes ?? 0), 0)
    : 0;
  const low = storage?.free != null && storage.free < storage.minFree;
  return (
    <section aria-labelledby="storage" className="space-y-3">
      <header>
        <h2 id="storage" className="text-base font-semibold tracking-tight">
          Storage
        </h2>
        <p className={muted}>
          Each coding task works in a folder of its own, which its setup, such as pnpm install, can
          make large.
          {storage &&
            (storage.keepDays > 0
              ? ` Stopped and cancelled tasks' folders are removed after ${storage.keepDays} days.`
              : " Stopped and cancelled tasks keep their folders until you remove them.")}
          {storage && ` New tasks wait while less than ${size(storage.minFree)} is free.`}
        </p>
      </header>
      {error && (
        <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">
          {error}
        </p>
      )}
      {!storage && !error && <p className={muted}>Measuring the task folders…</p>}
      {storage && (
        <p className={low ? "text-sm font-medium text-amber-700 dark:text-amber-300" : "text-sm"}>
          Task folders take {size(total)}.
          {storage.free !== null && ` ${size(storage.free)} is free on this disk.`}
          {low && " New tasks wait until there's more room."}
        </p>
      )}
      {storage && storage.folders.length + storage.leftover.length === 0 && (
        <p className={muted}>No task folders right now.</p>
      )}
      {storage && storage.folders.length + storage.leftover.length > 0 && (
        <ul className="divide-y divide-zinc-200 rounded-2xl border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
          {storage.folders.map((f) => {
            const done = f.status === "parked" || f.status === "cancelled";
            return (
              <li key={f.id} className="flex items-center gap-3 p-3">
                <div className="min-w-0 flex-1 text-sm">
                  <span className="block truncate font-medium">{f.ask}</span>
                  <span className={`block truncate ${muted}`}>
                    {folderName(f.project)} · {queueLabel[f.status]} · {size(f.bytes)}
                  </span>
                </div>
                {done && (
                  <Button
                    variant="danger"
                    className="h-8"
                    aria-label={`Remove the task ${f.ask} and its folder`}
                    disabled={busy !== undefined}
                    onClick={() => remove(f.id, () => api.queue.discard(f.id))}
                  >
                    {busy === f.id ? "Removing…" : "Remove"}
                  </Button>
                )}
              </li>
            );
          })}
          {storage.leftover.map((f) => (
            <li key={f.folder} className="flex items-center gap-3 p-3">
              <div className="min-w-0 flex-1 text-sm">
                <span className="block truncate font-medium">A folder no task uses</span>
                <code className={`block truncate font-mono text-xs ${muted}`} title={f.folder}>
                  {f.folder} · {size(f.bytes)}
                </code>
              </div>
              <Button
                variant="danger"
                className="h-8"
                aria-label={`Remove the left-over folder ${f.folder}`}
                disabled={busy !== undefined}
                onClick={() => remove(f.folder, () => api.queue.removeLeftover(f.folder))}
              >
                {busy === f.folder ? "Removing…" : "Remove"}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {storage && (
        <p className={muted}>
          Remove takes a stopped or cancelled task off the list with its folder and branch. Tasks at
          work or ready to merge keep theirs.{" "}
          <button
            type="button"
            onClick={() => void measure()}
            disabled={measuring}
            className="underline underline-offset-2 disabled:opacity-60"
          >
            {measuring ? "Measuring…" : "Measure again"}
          </button>
        </p>
      )}
    </section>
  );
}
