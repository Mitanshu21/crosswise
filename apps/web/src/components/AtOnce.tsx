import { useState } from "react";
import { api } from "../api";
import { useStore } from "../hooks";

/** How many coding tasks run at the same time, across all projects. */
export function AtOnce() {
  const queue = useStore((s) => s.queue);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState<number>();
  if (!queue) return null;
  const pick = async (count: number) => {
    setError(undefined);
    setSaving(count);
    try {
      await api.queue.atOnce(count);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Crosswise couldn't save that. Try again.");
    } finally {
      setSaving(undefined);
    }
  };
  const current = saving ?? queue.atOnce;
  return (
    <div className="space-y-2">
      <div role="radiogroup" aria-label="Tasks at once" className="flex gap-1">
        {Array.from({ length: queue.maxAtOnce }, (_, i) => i + 1).map((n) => (
          // biome-ignore lint/a11y/useSemanticElements: a row of buttons that act as radios reads better than tiny radio inputs
          <button
            key={n}
            type="button"
            role="radio"
            aria-checked={current === n}
            disabled={saving !== undefined}
            onClick={() => void pick(n)}
            className={`size-10 rounded-lg border text-sm font-medium tabular-nums focus-visible:outline-2 focus-visible:outline-sky-500 ${
              current === n
                ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                : "border-zinc-300 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-900"
            }`}
          >
            {n}
          </button>
        ))}
      </div>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        How many coding tasks run at the same time, across all your projects. Each works in a folder
        of its own, so they don't get in each other's way. More finish sooner but use your AI plan's
        limits faster.
      </p>
      {error && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}
