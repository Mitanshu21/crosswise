import { type FormEvent, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useStore } from "../hooks";
import { navigate } from "../routes";
import type { TaskView, Vendor } from "../types";
import { Button, onTouchScreen, sendsOnEnter, VendorDot, vendorName } from "./ui";

/**
 * Where the person types a task. Ctrl/Cmd+K focuses it from anywhere. A chat can be about one of
 * the projects, so it reads that project's code: fixed by `project`, or picked here.
 */
export function Composer({
  onCreated,
  project,
  models = ["anthropic", "openai"],
}: {
  onCreated: (task: TaskView) => void;
  project?: string;
  /** The AIs set up. With one, there's no one to pick; with none, it points to Settings. */
  models?: readonly Vendor[];
}) {
  const none = models.length === 0;
  const projects = useStore((s) => s.projects);
  const present = projects.filter((p) => !p.missing);
  const [picked, setPicked] = useState("");
  const about = project ?? (present.some((p) => p.folder === picked) ? picked : undefined);
  const aboutName = projects.find((p) => p.folder === about)?.name;
  const [ask, setAsk] = useState("");
  const [doer, setDoer] = useState<Vendor | "auto">("auto");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const input = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (!ask.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      // On Auto an answer skips the review to save its tokens; Double-check asks for one.
      const task = await api.createTask(ask, doer === "auto" ? undefined : doer, about, "auto");
      setAsk("");
      onCreated(task);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the task");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={submit}
      className="rounded-2xl border border-zinc-200 bg-white p-3 shadow-sm dark:border-zinc-800 dark:bg-zinc-900"
    >
      <label htmlFor="ask" className="sr-only">
        What should Crosswise do?
      </label>
      <textarea
        id="ask"
        ref={input}
        value={ask}
        rows={2}
        placeholder={aboutName ? `Ask about ${aboutName}. It can read its code.` : "Ask anything."}
        onChange={(e) => setAsk(e.target.value)}
        onKeyDown={(e) => {
          if (sendsOnEnter(e)) {
            e.preventDefault();
            void submit();
          }
        }}
        className="w-full resize-none bg-transparent text-[15px] leading-6 outline-none placeholder:text-zinc-500 dark:placeholder:text-zinc-400"
      />
      <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
        {!project && present.length > 0 && (
          <select
            aria-label="Project to ask about"
            value={about ?? ""}
            onChange={(e) => setPicked(e.target.value)}
            className="max-w-[45%] truncate rounded-full border border-zinc-300 bg-white px-2.5 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
          >
            <option value="">No project</option>
            {present.map((p) => (
              <option key={p.folder} value={p.folder}>
                {p.name}
              </option>
            ))}
          </select>
        )}
        {models.length > 1 && (
          <fieldset className="flex items-center gap-1 text-xs" aria-label="Who does the work">
            {(["auto", "anthropic", "openai"] as const).map((option) => (
              <label
                key={option}
                className={`flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-zinc-400 ${
                  doer === option
                    ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                    : "text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                }`}
              >
                <input
                  type="radio"
                  name="doer"
                  value={option}
                  checked={doer === option}
                  onChange={() => setDoer(option)}
                  className="sr-only"
                />
                {option !== "auto" && <VendorDot vendor={option} />}
                {option === "auto" ? (
                  "Auto"
                ) : (
                  <span>
                    {vendorName[option]}
                    <span className="hidden sm:inline"> does it</span>
                  </span>
                )}
              </label>
            ))}
          </fieldset>
        )}
        <div className="ml-auto flex items-center gap-3">
          {!onTouchScreen() && (
            <kbd className="hidden text-xs text-zinc-500 sm:inline dark:text-zinc-400">
              Enter to send
            </kbd>
          )}
          <Button type="submit" variant="primary" disabled={!ask.trim() || busy || none}>
            {busy ? "Starting…" : "Start"}
          </Button>
        </div>
      </div>
      {none && (
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300">
          No AI is set up yet.{" "}
          <button
            type="button"
            onClick={() => navigate({ page: "settings" })}
            className="font-medium underline underline-offset-2"
          >
            Set up your AIs
          </button>
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-rose-600 dark:text-rose-400">
          {error}
        </p>
      )}
    </form>
  );
}
