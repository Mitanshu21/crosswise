import { useState } from "react";
import { api } from "../api";
import { useStore } from "../hooks";
import type { Vendor } from "../types";
import { vendorName } from "./ui";

type Mode = "ask" | "auto" | "trusted";

/** How this project's commands are approved: each by the person, by the reviewer AI, or none. */
export function ApprovalChoice({
  project,
  models = ["anthropic", "openai"],
}: {
  project: string;
  models?: readonly Vendor[] | undefined;
}) {
  const saved = useStore((s) => s.queue?.settings?.[project]) ?? {};
  const [saving, setSaving] = useState<Mode>();
  const [error, setError] = useState<string>();
  const mode: Mode = saved.approvals ?? "ask";
  const checker =
    models.length === 1 ? `A fresh ${vendorName[models[0] as Vendor]} session` : "The other AI";
  const choices: Array<[Mode, string, string]> = [
    [
      "ask",
      "Ask",
      "You approve each command in chats. Coding tasks run only the commands you allowed.",
    ],
    [
      "auto",
      "Auto",
      `${checker} checks each command and runs it when it's routine and safe. When it has doubts, a chat asks you and a coding task goes without it. Each check costs a short review's tokens.`,
    ],
    [
      "trusted",
      "Trusted",
      "Commands run without asking. A script the AI writes then runs as you and can do what you can, so use it only where you'd let it change things freely.",
    ],
  ];
  const save = async (next: Mode) => {
    setSaving(next);
    setError(undefined);
    try {
      await api.queue.settings(project, {
        ...(saved.test ? { test: saved.test } : {}),
        ...(saved.setup ? { setup: saved.setup } : {}),
        ...(saved.review ? { review: saved.review } : {}),
        ...(saved.reviewer ? { reviewer: saved.reviewer } : {}),
        approvals: next,
      });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't save the approvals");
    } finally {
      setSaving(undefined);
    }
  };
  return (
    <section aria-labelledby="approvals" className="space-y-2">
      <h2 id="approvals" className="text-sm font-medium">
        Approvals
      </h2>
      {error && (
        <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">
          {error}
        </p>
      )}
      <div role="radiogroup" aria-labelledby="approvals" className="grid gap-2 sm:grid-cols-3">
        {choices.map(([value, label, hint]) => (
          // biome-ignore lint/a11y/useSemanticElements: cards that act as radios, each with its own explanation
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={mode === value}
            disabled={saving !== undefined}
            onClick={() => mode !== value && void save(value)}
            className={`rounded-lg border p-3 text-left text-sm transition-colors focus-visible:outline-2 focus-visible:outline-sky-500 disabled:opacity-60 ${
              mode === value
                ? "border-zinc-900 bg-zinc-50 dark:border-zinc-100 dark:bg-zinc-900"
                : "border-zinc-200 hover:border-zinc-400 dark:border-zinc-800 dark:hover:border-zinc-600"
            }`}
          >
            <span className="block font-medium">{saving === value ? `${label}…` : label}</span>
            <span className="mt-0.5 block text-zinc-500 dark:text-zinc-400">{hint}</span>
          </button>
        ))}
      </div>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        In every mode, reads and the project's own tests and builds run without asking. Commands
        that delete, install, push or fetch, download, use sudo, or name a place outside the project
        always ask in chats and are refused in coding tasks. A change applies at once, to running
        tasks too, and each task lists what ran without asking.
      </p>
    </section>
  );
}
