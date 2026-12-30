import { type FormEvent, useEffect, useState } from "react";
import { ApiError, api } from "../api";
import { Button } from "./ui";

/** Matches the server's limit (apps/server/src/notes.ts); a test keeps the two in step. */
export const MAX_NOTES = 8_000;

type Status =
  | { kind: "loading" }
  | { kind: "unloaded"; message: string }
  | { kind: "ready" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "error"; message: string }
  | { kind: "conflict" };

/** The person's own notes, which every new task reads. Only they can change them. */
export function NotesPanel() {
  const [text, setText] = useState("");
  const [saved, setSaved] = useState("");
  /** The version this draft started from, so a save can't overwrite a newer one. */
  const [base, setBase] = useState(0);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new attempt is how "Try again" reloads.
  useEffect(() => {
    let live = true;
    setStatus({ kind: "loading" });
    api
      .getNotes()
      .then((notes) => {
        if (!live) return;
        setText(notes.text);
        setSaved(notes.text);
        setBase(notes.updatedAt);
        setStatus({ kind: "ready" });
      })
      .catch((error: unknown) => {
        // Nothing can be saved until the real notes have loaded, or a save could wipe them.
        if (live) {
          setStatus({ kind: "unloaded", message: errorText(error, "Couldn't load your notes") });
        }
      });
    return () => {
      live = false;
    };
  }, [attempt]);

  const editable =
    status.kind !== "loading" && status.kind !== "unloaded" && status.kind !== "saving";
  const canSave = editable && status.kind !== "conflict";
  const changed = text.trim() !== saved;
  const tooLong = text.trim().length > MAX_NOTES;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!canSave || !changed || tooLong) return;
    setStatus({ kind: "saving" });
    try {
      const notes = await api.saveNotes(text, base);
      setText(notes.text);
      setSaved(notes.text);
      setBase(notes.updatedAt);
      setStatus({ kind: "saved" });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) setStatus({ kind: "conflict" });
      else setStatus({ kind: "error", message: errorText(error, "Couldn't save your notes") });
    }
  }

  return (
    <form onSubmit={save} className="mx-auto max-w-2xl space-y-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Your notes</h1>
        <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
          What Crosswise should know about you and how you like things done. Every new task reads
          these, and only you can change them.
        </p>
      </div>
      <label htmlFor="notes" className="sr-only">
        Your notes
      </label>
      <textarea
        id="notes"
        value={text}
        disabled={!editable}
        onChange={(e) => {
          setText(e.target.value);
          if (status.kind === "saved") setStatus({ kind: "ready" });
        }}
        rows={14}
        placeholder={
          "I'm in Bengaluru (IST).\nKeep answers short.\nNever comment on PRs in the infra repo."
        }
        aria-describedby="notes-count"
        className="w-full resize-y rounded-xl border border-zinc-300 bg-white p-3 text-sm leading-relaxed focus:outline-2 focus:outline-sky-500 disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-900"
      />
      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={!canSave || !changed || tooLong}>
          Save
        </Button>
        {status.kind === "conflict" && (
          <Button type="button" onClick={() => setAttempt((n) => n + 1)}>
            Load the newer notes
          </Button>
        )}
        {status.kind === "unloaded" && (
          <Button type="button" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </Button>
        )}
        <span
          id="notes-count"
          className={`text-xs ${tooLong ? "text-rose-600 dark:text-rose-400" : "text-zinc-500 dark:text-zinc-400"}`}
        >
          {text.trim().length.toLocaleString()} / {MAX_NOTES.toLocaleString()}
        </span>
        <span role="status" className="ml-auto text-sm">
          {status.kind === "saving" && (
            <span className="text-zinc-500 dark:text-zinc-400">Saving…</span>
          )}
          {status.kind === "saved" && (
            <span className="text-emerald-700 dark:text-emerald-400">Saved</span>
          )}
          {status.kind === "conflict" && (
            <span className="text-amber-700 dark:text-amber-400">
              Your notes were changed somewhere else. Copy anything you want to keep first.
            </span>
          )}
          {(status.kind === "error" || status.kind === "unloaded") && (
            <span className="text-rose-600 dark:text-rose-400">{status.message}</span>
          )}
        </span>
      </div>
    </form>
  );
}

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? `${fallback}: ${error.message}` : fallback;
