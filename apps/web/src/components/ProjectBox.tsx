import { type FormEvent, useState } from "react";
import { api } from "../api";
import { folderName, openChat } from "../routes";
import type { Vendor } from "../types";
import { looksLikeQuestion } from "../workspace";
import { Button, onTouchScreen, sendsOnEnter } from "./ui";

/**
 * One box per project, with nothing to choose: a question is answered right here, a change
 * becomes a task. It decides from the words; an answer that should have been a change has
 * Make this change. Who does the work and who reviews it come from the project's settings.
 */
export function ProjectBox({
  project,
  doers,
  models,
  onError,
}: {
  project: string;
  /** The AIs that can edit code here; none when coding tasks are off. */
  doers: readonly Vendor[];
  /** The AIs that can answer. */
  models: readonly Vendor[];
  onError: (error: string | undefined) => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const asks = looksLikeQuestion(text) || doers.length === 0;
  const canSend = Boolean(text.trim()) && !busy && models.length > 0;

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!canSend) return;
    setBusy(true);
    onError(undefined);
    try {
      if (asks) {
        const chat = await api.createTask(text, models[0], project);
        setText("");
        openChat({ id: chat.id, project });
      } else {
        await api.queue.add(project, text, doers[0]);
        setText("");
      }
    } catch (failure) {
      onError(failure instanceof Error ? failure.message : "That didn't go through");
    } finally {
      setBusy(false);
    }
  };

  const name = folderName(project);
  const typed = Boolean(text.trim());
  return (
    <form
      onSubmit={(e) => void send(e)}
      className="rounded-xl border border-zinc-200 bg-white p-3 shadow-sm focus-within:border-zinc-400 dark:border-zinc-800 dark:bg-zinc-900 dark:focus-within:border-zinc-600"
    >
      <label htmlFor="project-box" className="sr-only">
        Ask about {name}, or describe a change
      </label>
      <textarea
        id="project-box"
        rows={2}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (sendsOnEnter(e)) {
            e.preventDefault();
            void send();
          }
        }}
        placeholder={`Ask about ${name}, or describe a change`}
        className="w-full resize-none bg-transparent text-[15px] leading-6 outline-none placeholder:text-zinc-500 dark:placeholder:text-zinc-400"
      />
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-zinc-500 dark:text-zinc-400">
          {models.length === 0
            ? "No AI is set up. See Settings."
            : typed
              ? `${asks ? "Answers from the code, changing nothing." : "Makes the change as a task, then checks it."}${onTouchScreen() ? "" : " Enter sends."}`
              : ""}
        </p>
        <Button type="submit" variant="primary" className="shrink-0" disabled={!canSend}>
          {busy ? "Sending…" : "Send"}
        </Button>
      </div>
    </form>
  );
}
