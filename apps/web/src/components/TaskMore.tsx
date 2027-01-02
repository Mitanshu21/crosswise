import { type FormEvent, useState } from "react";
import { api } from "../api";
import type { QueueItem } from "../types";
import { Button, relativeTime, sendsOnEnter } from "./ui";

const box =
  "w-full resize-y rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm outline-none focus:border-zinc-500 dark:border-zinc-700 dark:bg-zinc-950";

/** A task not started yet can be rewritten; once it has, the person adds to it instead. */
export const canEdit = (item: QueueItem) =>
  (item.status === "queued" || item.status === "blocked") &&
  item.attempts.length === 0 &&
  !item.folder;

/** What adding does now, said before they send, so nothing about it is a surprise. */
function hint(item: QueueItem): string {
  switch (item.status) {
    case "queued":
    case "blocked":
      return "It starts with this added.";
    case "editing":
    case "testing":
    case "reviewing":
      return "It stops what it's doing and carries on with this. Its work so far stays.";
    case "ready":
      return "It makes this change on the same branch, then the tests and review run again.";
    default:
      if (item.stop === "setup") return "It starts again in a fresh folder, with this added.";
      return "It tries again with this, on the same branch.";
  }
}

/** What the person added after giving the task, oldest first. */
export function Added({ item }: { item: QueueItem }) {
  if (!item.more?.length) return null;
  return (
    <div className="space-y-1">
      <h3 className="text-xs font-medium text-zinc-500 dark:text-zinc-400">You added</h3>
      <ul className="space-y-1">
        {item.more.map((more) => (
          <li
            key={more.at}
            className="border-l-2 border-zinc-300 pl-3 text-sm whitespace-pre-wrap dark:border-zinc-700"
          >
            {more.text}{" "}
            <span className="text-xs text-zinc-500 dark:text-zinc-400">
              {relativeTime(more.at)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** One box for more instructions, whatever the task is doing. Enter sends. */
export function TellMore({ item }: { item: QueueItem }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const id = `more-${item.id}`;

  async function send(e?: FormEvent) {
    e?.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.queue.more(item.id, text);
      setText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add that");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={send} className="space-y-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        Add to this task
      </label>
      <div className="flex items-end gap-2">
        <textarea
          id={id}
          value={text}
          rows={1}
          placeholder="Change or add something, like “make the button blue too”"
          aria-describedby={`${id}-hint`}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (sendsOnEnter(e)) {
              e.preventDefault();
              void send();
            }
          }}
          className={box}
        />
        <Button type="submit" variant="primary" disabled={!text.trim() || busy}>
          Add
        </Button>
      </div>
      <p id={`${id}-hint`} className="text-xs text-zinc-500 dark:text-zinc-400">
        {hint(item)}
      </p>
      {error && (
        <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">
          {error}
        </p>
      )}
    </form>
  );
}

/** Rewrites a task that hasn't started. If it starts first, the text stays for the box below. */
export function EditAsk({ item, onDone }: { item: QueueItem; onDone: () => void }) {
  const [text, setText] = useState(item.ask);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function save(e?: FormEvent) {
    e?.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.queue.edit(item.id, text);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save it");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="space-y-2">
      <label htmlFor={`edit-${item.id}`} className="sr-only">
        The task
      </label>
      <textarea
        id={`edit-${item.id}`}
        value={text}
        rows={3}
        // biome-ignore lint/a11y/noAutofocus: opened by pressing Edit, so the box is what they want
        autoFocus
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onDone();
          else if (sendsOnEnter(e)) {
            e.preventDefault();
            void save();
          }
        }}
        className={box}
      />
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={!text.trim() || busy}>
          Save
        </Button>
        <Button onClick={onDone}>Cancel</Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">
          {error}
        </p>
      )}
    </form>
  );
}
