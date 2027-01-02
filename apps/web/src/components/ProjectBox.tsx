import { type FormEvent, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { folderName, openChat } from "../routes";
import type { QueueItem, ReviewChoice, Vendor } from "../types";
import { looksLikeQuestion } from "../workspace";
import { Button, onTouchScreen, sendsOnEnter } from "./ui";

const AUTO = {
  value: "auto" as const,
  label: "Auto",
  hint: "Reviews only big or risky changes. Answers wait for Double-check.",
};

export const REVIEW_CHOICES: ReadonlyArray<{ value: ReviewChoice; label: string; hint: string }> = [
  AUTO,
  { value: "always", label: "Always", hint: "Reviews every change and every answer." },
  {
    value: "none",
    label: "Off",
    hint: "Only the tests check a change. Saves the review's tokens.",
  },
];

/**
 * One box per project: a question is answered right here, a change becomes a task. It decides
 * from the words; an answer that should have been a change has Make this change. The one
 * choice beside Send is when the work is reviewed; who reviews is the project's setting.
 */
export function ProjectBox({
  project,
  doers,
  models,
  startReview,
  reviewer,
  onError,
  onAdded,
}: {
  project: string;
  /** The AIs that can edit code here; none when coding tasks are off. */
  doers: readonly Vendor[];
  /** The AIs that can answer. */
  models: readonly Vendor[];
  /** The project's own setting, where the choice starts. */
  startReview: ReviewChoice;
  /** Who reviews here, to name in the hints. */
  reviewer: string;
  onError: (error: string | undefined) => void;
  /** A change went in as a task. */
  onAdded?: (item: QueueItem) => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<ReviewChoice>(startReview);
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => setReview(startReview), [startReview]);
  useEffect(() => {
    if (!menu) return;
    const close = (e: PointerEvent | KeyboardEvent) => {
      if (
        e instanceof KeyboardEvent
          ? e.key === "Escape"
          : !menuRef.current?.contains(e.target as Node)
      )
        setMenu(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [menu]);

  const asks = looksLikeQuestion(text) || doers.length === 0;
  const canSend = Boolean(text.trim()) && !busy && models.length > 0;
  const chosen = REVIEW_CHOICES.find((c) => c.value === review) ?? AUTO;

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!canSend) return;
    setBusy(true);
    onError(undefined);
    try {
      if (asks) {
        const chat = await api.createTask(text, models[0], project, review);
        setText("");
        openChat({ id: chat.id, project });
      } else {
        const item = await api.queue.add(project, text, doers[0], review);
        setText("");
        onAdded?.(item);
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
        <div ref={menuRef} className="relative shrink-0">
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={menu}
            onClick={() => setMenu(!menu)}
            title={`${chosen.hint} ${reviewer} reviews, as Project settings say.`}
            className="rounded-full border border-zinc-300 px-2.5 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            Review: {chosen.label}
          </button>
          {menu && (
            <div
              role="menu"
              aria-label="When to review"
              className="absolute top-full right-0 z-10 mt-2 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-zinc-200 bg-white p-1 shadow-lg dark:border-zinc-700 dark:bg-zinc-900"
            >
              {REVIEW_CHOICES.map((choice) => (
                <button
                  key={choice.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={choice.value === review}
                  onClick={() => {
                    setReview(choice.value);
                    setMenu(false);
                  }}
                  className="block w-full rounded-lg px-3 py-2 text-left hover:bg-zinc-50 aria-checked:bg-zinc-100 dark:hover:bg-zinc-800 dark:aria-checked:bg-zinc-800"
                >
                  <span className="block text-sm font-medium">{choice.label}</span>
                  <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                    {choice.hint}
                  </span>
                </button>
              ))}
              <p className="px-3 pt-1 pb-2 text-xs text-zinc-500 dark:text-zinc-400">
                {reviewer} reviews. Change who in Project settings.
              </p>
            </div>
          )}
        </div>
        <Button type="submit" variant="primary" className="shrink-0" disabled={!canSend}>
          {busy ? "Sending…" : "Send"}
        </Button>
      </div>
    </form>
  );
}
