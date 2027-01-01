import { type FormEvent, useEffect, useState } from "react";
import { api } from "../api";
import { folderName, openChat } from "../routes";
import type { ReviewChoice, Vendor } from "../types";
import { looksLikeQuestion } from "../workspace";
import { Button, onTouchScreen, sendsOnEnter, vendorName } from "./ui";

export type Mode = "ask" | "do";

/** Who does the work and who checks it, as one choice. */
export interface Pick {
  doer: Vendor;
  review: ReviewChoice;
}

const other = (vendor: Vendor): Vendor => (vendor === "anthropic" ? "openai" : "anthropic");

/** The choices there are: each AI that can do the work, with each review it can have. */
export function picks(doers: readonly Vendor[], models: readonly Vendor[]): Pick[] {
  return doers.flatMap((doer) => [
    ...(models.includes(other(doer)) ? [{ doer, review: "other" as const }] : []),
    { doer, review: "same" as const },
    { doer, review: "none" as const },
  ]);
}

export function pickLabel({ doer, review }: Pick): string {
  const name = vendorName[doer];
  if (review === "other") return `${name} does it, ${vendorName[other(doer)]} reviews`;
  if (review === "same") return `${name} does it and reviews it`;
  return `${name} does it, no review`;
}

const PICK_TITLE =
  "Another AI catches the most. The same AI, in a fresh session, costs the same and catches less. No review saves those tokens: a task's tests still run, and an action that changes something is still checked and waits for you.";

const key = (project: string) => `crosswise.pick:${project}`;
const encode = (pick: Pick) => `${pick.doer}:${pick.review}`;

/** The last pick for this project when it's still offered, or the project's default. */
function startingPick(project: string, offered: Pick[], sameByDefault: boolean): Pick | undefined {
  const saved = localStorage.getItem(key(project));
  const found = offered.find((p) => encode(p) === saved);
  if (found) return found;
  const review = sameByDefault ? "same" : "other";
  return offered.find((p) => p.review === review) ?? offered[0];
}

/**
 * One box per project: a question is answered right here, a change becomes a task. It guesses
 * which from the words, and Ask or Do overrides the guess.
 */
export function ProjectBox({
  project,
  doers,
  models,
  sameByDefault,
  draft,
  onError,
}: {
  project: string;
  /** The AIs that can edit code here; none when the task queue is off. */
  doers: readonly Vendor[];
  /** The AIs that can answer and review. */
  models: readonly Vendor[];
  /** The project is set to have the same AI review its work. */
  sameByDefault: boolean;
  /** Words put in the box from an answer, as a task to do. */
  draft?: { text: string; at: number } | undefined;
  onError: (error: string | undefined) => void;
}) {
  const [text, setText] = useState("");
  const [chosen, setChosen] = useState<Mode>();
  const [busy, setBusy] = useState(false);
  const canDo = doers.length > 0;
  const guess: Mode = looksLikeQuestion(text) || !canDo ? "ask" : "do";
  const mode: Mode = canDo ? (chosen ?? guess) : "ask";
  const offered = picks(mode === "do" ? doers : models, models);
  const [pickKey, setPickKey] = useState<string>();
  const pick =
    offered.find((p) => encode(p) === pickKey) ?? startingPick(project, offered, sameByDefault);

  useEffect(() => {
    if (!draft) return;
    setText(draft.text);
    setChosen("do");
  }, [draft]);

  const choosePick = (value: string) => {
    setPickKey(value);
    localStorage.setItem(key(project), value);
  };

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!text.trim() || busy || !pick) return;
    setBusy(true);
    onError(undefined);
    try {
      if (mode === "ask") {
        const chat = await api.createTask(text, pick.doer, project, pick.review);
        setText("");
        setChosen(undefined);
        openChat({ id: chat.id, project });
      } else {
        await api.queue.add(project, text, pick.doer, pick.review);
        setText("");
        setChosen(undefined);
      }
    } catch (failure) {
      onError(failure instanceof Error ? failure.message : "That didn't go through");
    } finally {
      setBusy(false);
    }
  };

  const name = folderName(project);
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
        onChange={(e) => {
          setText(e.target.value);
          if (!e.target.value.trim()) setChosen(undefined);
        }}
        onKeyDown={(e) => {
          if (sendsOnEnter(e)) {
            e.preventDefault();
            void send();
          }
        }}
        placeholder={`Ask about ${name}, or describe a change`}
        className="w-full resize-none bg-transparent text-[15px] leading-6 outline-none placeholder:text-zinc-500 dark:placeholder:text-zinc-400"
      />
      <div className="flex flex-wrap items-center gap-2">
        <fieldset
          aria-label="Ask or do"
          className="flex rounded-lg border border-zinc-300 p-0.5 text-sm dark:border-zinc-700"
        >
          {(["ask", "do"] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              disabled={m === "do" && !canDo}
              title={
                m === "do" && !canDo
                  ? "Coding tasks need Claude Code or Codex signed in on this computer. See Settings."
                  : m === "ask"
                    ? "Answer it from the code, changing nothing"
                    : "Make the change as a task, in a folder of its own"
              }
              onClick={() => setChosen(m)}
              className="rounded-md px-2.5 py-1 font-medium text-zinc-600 aria-pressed:bg-zinc-900 aria-pressed:text-white disabled:opacity-40 dark:text-zinc-300 dark:aria-pressed:bg-zinc-100 dark:aria-pressed:text-zinc-900"
            >
              {m === "ask" ? "Ask" : "Do"}
            </button>
          ))}
        </fieldset>
        {pick && (
          <select
            aria-label="Who does it and who reviews"
            title={PICK_TITLE}
            value={encode(pick)}
            onChange={(e) => choosePick(e.target.value)}
            className="max-w-full min-w-0 rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
          >
            {offered.map((p) => (
              <option key={encode(p)} value={encode(p)}>
                {pickLabel(p)}
              </option>
            ))}
          </select>
        )}
        <Button
          type="submit"
          variant="primary"
          className="ml-auto"
          disabled={!text.trim() || busy || !pick}
        >
          {busy ? "Starting…" : mode === "ask" ? "Send" : "Add task"}
        </Button>
      </div>
      {text.trim() && (
        <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
          {mode === "ask"
            ? "Answered here from the code; nothing changes."
            : "Becomes a task: made in a folder of its own, then checked."}
          {chosen === undefined && canDo && " Pick Ask or Do if that's not what you meant."}
          {!onTouchScreen() && " Enter sends, Shift+Enter adds a line."}
        </p>
      )}
      {!pick && (
        <p role="alert" className="mt-2 text-xs text-rose-600 dark:text-rose-400">
          No AI is set up. See Settings.
        </p>
      )}
    </form>
  );
}
