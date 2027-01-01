import { useEffect, useState } from "react";
import { api } from "../api";
import { openChat } from "../routes";
import type { QueueItem } from "../types";
import { answered } from "../workspace";
import { Button } from "./ui";

/** The one step that gets a waiting or stopped task going again, if there is one. */
export function queueFix(
  item: QueueItem,
): { label: string; title: string; run: () => Promise<unknown> } | undefined {
  if (item.status === "blocked") {
    if (item.wait?.kind === "uncommitted") {
      const { count } = item.wait;
      return {
        label: "Use last commit",
        title: `Start from your last commit. Your ${count} uncommitted ${count === 1 ? "file isn't" : "files aren't"} included, and ${count === 1 ? "stays" : "stay"} as ${count === 1 ? "it is" : "they are"}.`,
        run: () => api.queue.act(item.id, "from-last-commit"),
      };
    }
    return {
      label: "Check again",
      title: "Look at the project again now",
      run: () => api.queue.act(item.id, "retry"),
    };
  }
  // Answered in words already: nothing to fix, and Remove takes it off the list.
  if (answered(item)) return undefined;
  if (item.status === "parked") {
    if (item.stop === "no-changes") {
      return {
        label: "Ask instead",
        title:
          "Ask it as a question about the project: answered here from the code, and this task is removed",
        run: async () => {
          const chat = await api.createTask(item.ask, item.doer, item.project, "auto");
          // It's asked now, so the stopped task has nothing left to do.
          await api.queue.discard(item.id);
          openChat(chat);
        },
      };
    }
    return {
      label: "Try again",
      title: "Start the task over",
      run: () => api.queue.act(item.id, "retry"),
    };
  }
  return undefined;
}

/** That step as a button, for a row on Home or in the project's task list. */
export function QueueFixButton({
  item,
  onError,
  primary,
}: {
  item: QueueItem;
  onError: (error: string | undefined) => void;
  primary?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const fix = queueFix(item);
  if (!fix) return null;
  const press = async () => {
    setBusy(true);
    onError(undefined);
    try {
      await fix.run();
    } catch (failure) {
      onError(failure instanceof Error ? failure.message : "That didn't work");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button
      variant={primary ? "primary" : "secondary"}
      className="h-8 shrink-0"
      title={fix.title}
      disabled={busy}
      onClick={() => void press()}
    >
      {fix.label}
    </Button>
  );
}

/**
 * Takes a task off the list. A task with work in it (a change ready or kept after a stop) asks
 * once more, since its folder and branch go too.
 */
export function RemoveButton({
  item,
  onError,
}: {
  item: QueueItem;
  onError: (error: string | undefined) => void;
}) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  const hasWork = item.status === "ready" || (item.change?.files ?? 0) > 0;
  const remove = async () => {
    if (hasWork && !armed) return setArmed(true);
    setBusy(true);
    onError(undefined);
    try {
      await api.queue.discard(item.id);
    } catch (failure) {
      onError(failure instanceof Error ? failure.message : "Couldn't remove it");
      setBusy(false);
      setArmed(false);
    }
  };
  return (
    <Button
      variant={armed ? "danger" : "secondary"}
      className="h-8 shrink-0"
      disabled={busy}
      title={hasWork ? "Removes the task with its folder and branch" : "Takes it off the list"}
      onClick={() => void remove()}
    >
      {armed ? "Delete its work?" : "Remove"}
    </Button>
  );
}
