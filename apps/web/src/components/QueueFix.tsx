import { useState } from "react";
import { api } from "../api";
import { navigate } from "../routes";
import type { QueueItem } from "../types";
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
  if (item.status === "parked") {
    if (item.stop === "no-changes") {
      return {
        label: "Ask in Chat",
        title: "Ask it as a chat about this project, where both AIs can read the code and answer",
        run: async () => {
          const chat = await api.createTask(item.ask, undefined, item.project);
          navigate({ page: "chats", id: chat.id });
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
