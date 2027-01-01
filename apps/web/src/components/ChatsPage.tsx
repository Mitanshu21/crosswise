import { useState } from "react";
import { api, type Features } from "../api";
import { useStore } from "../hooks";
import { navigate, openChat } from "../routes";
import type { TaskView } from "../types";
import { Composer } from "./Composer";
import { TaskDetail } from "./TaskDetail";
import { TaskList } from "./TaskList";
import { Button } from "./ui";

/** Chats: the list, the open one, and the box to start another. */
export function ChatsPage({
  id,
  features,
  onCreated,
}: {
  id: string | undefined;
  features: Features | undefined;
  onCreated: (task: TaskView) => void;
}) {
  const tasks = useStore((s) => s.tasks);
  const task = id ? tasks.find((t) => t.id === id) : undefined;
  const [briefing, setBriefing] = useState(false);
  const [briefError, setBriefError] = useState<string>();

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

  return (
    <div className="grid min-h-full md:grid-cols-[280px_1fr]">
      <div
        className={`space-y-3 border-zinc-200 p-3 md:border-r dark:border-zinc-800 ${id ? "hidden md:block" : ""}`}
      >
        <div className="flex items-center gap-2 px-1 pt-1">
          <h1 className="text-lg font-semibold tracking-tight">Chats</h1>
          {features?.github && (
            <Button className="ml-auto h-8" disabled={briefing} onClick={() => void briefNow()}>
              {briefing ? "Starting…" : "Brief me now"}
            </Button>
          )}
        </div>
        {features?.brief && (
          <p className="px-1 text-xs text-zinc-500 dark:text-zinc-400">
            Brief every day at {features.brief.at} ({features.brief.timeZone})
          </p>
        )}
        {briefError && (
          <p role="alert" className="px-1 text-xs text-rose-600 dark:text-rose-400">
            {briefError}
          </p>
        )}
        <nav aria-label="Tasks">
          <TaskList
            selected={id}
            onSelect={(next) => openChat(tasks.find((t) => t.id === next) ?? { id: next })}
          />
        </nav>
      </div>
      {/* On a phone the list has the page, with the box to start a chat kept in reach below it. */}
      <div
        className={`flex min-w-0 flex-col ${id ? "" : "sticky bottom-0 self-end md:static md:self-auto"}`}
      >
        <div className={`flex-1 px-4 py-6 md:px-10 ${id ? "" : "hidden md:block"}`}>
          {id && (
            <button
              type="button"
              onClick={() => navigate({ page: "chats" })}
              className="mb-4 text-sm text-zinc-500 md:hidden dark:text-zinc-400"
            >
              ← Chats
            </button>
          )}
          {task ? (
            <TaskDetail key={task.id} task={task} />
          ) : id ? (
            <p className="text-sm text-zinc-500 dark:text-zinc-400">
              That chat isn't here any more.
            </p>
          ) : (
            <div className="mx-auto mt-24 max-w-md text-center">
              <h2 className="text-2xl font-semibold tracking-tight">
                Ask, then check what matters
              </h2>
              <p className="mt-3 text-zinc-500 dark:text-zinc-400">
                {features?.models?.length === 1
                  ? "Double-check on an answer has the same AI review it in a fresh session."
                  : "Double-check on an answer has the other AI review it."}{" "}
                Anything that sends or changes something waits for you.
              </p>
            </div>
          )}
        </div>
        <div className="sticky bottom-0 mx-auto w-full max-w-3xl bg-zinc-50 px-4 pb-4 md:px-10 md:pb-6 dark:bg-zinc-950">
          <Composer
            onCreated={onCreated}
            {...(features?.models ? { models: features.models } : {})}
          />
        </div>
      </div>
    </div>
  );
}
