import { useEffect, useState } from "react";
import { api, type CommandRule } from "../api";
import { Button } from "./ui";

/** The commands the person allowed for good, which run without asking. Only they add or remove one. */
export function CommandRulesPanel({
  projects,
  active = true,
}: {
  projects: readonly string[];
  /** Loads the list again each time it becomes true, so a rule added on a card shows up. */
  active?: boolean;
}) {
  const [rules, setRules] = useState<CommandRule[]>();
  const [error, setError] = useState<string>();
  const [removing, setRemoving] = useState<string>();

  useEffect(() => {
    if (!active) return;
    let live = true;
    setError(undefined);
    api
      .commandRules()
      .then((list) => live && setRules(list))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [active]);

  async function remove(id: string) {
    setRemoving(id);
    setError(undefined);
    try {
      await api.removeCommandRule(id);
      setRules((list) => list?.filter((rule) => rule.id !== id));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not remove it");
    } finally {
      setRemoving(undefined);
    }
  }

  return (
    <section aria-labelledby="command-rules" className="mx-auto mt-10 max-w-3xl space-y-3">
      <header>
        <h2 id="command-rules" className="text-base font-semibold tracking-tight">
          Commands that run without asking
        </h2>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Commands run in {projects.join(", ")}. These never ask: ones that only read inside the
          project, such as <code>ls</code>, <code>cat</code>, <code>grep</code>,{" "}
          <code>git status</code> and <code>git diff</code>, and its own test and build commands,
          such as <code>pnpm test</code>. Anything else asks once, and Always allow adds it here.
          Deleting, installing, pushing, the network and <code>sudo</code> always ask.
        </p>
      </header>
      {error && (
        <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
          {error}
        </p>
      )}
      {rules === undefined && !error && (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">Loading…</p>
      )}
      {rules?.length === 0 && (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          None allowed yet. Press Always allow on a command's approval to add one.
        </p>
      )}
      {rules && rules.length > 0 && (
        <ul className="divide-y divide-zinc-200 rounded-2xl border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
          {rules.map((rule) => (
            <li key={rule.id} className="flex items-center gap-3 p-3">
              <div className="min-w-0 flex-1">
                <code title={rule.command} className="block truncate font-mono text-[13px]">
                  {rule.command}
                </code>
                <span className="block truncate text-xs text-zinc-500 dark:text-zinc-400">
                  {rule.tool === "start_process" ? "Keeps running" : "Runs to the end"}
                  {rule.pattern ? ", with any plain words after it," : ""} in{" "}
                  {rule.cwd === "*" ? "every project" : rule.cwd}
                </span>
              </div>
              <Button
                variant="danger"
                className="h-8"
                disabled={removing === rule.id}
                aria-label={`Stop allowing ${rule.command}`}
                onClick={() => void remove(rule.id)}
              >
                {removing === rule.id ? "Removing…" : "Remove"}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
