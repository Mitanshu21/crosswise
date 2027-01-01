import { type FormEvent, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { folderName, navigate } from "../routes";
import { Button } from "./ui";

/**
 * Picks a git project under the home folder and asks once before adding it, since agents can then
 * change files and run commands there.
 */
export function AddProject({ onClose }: { onClose: () => void }) {
  const [candidates, setCandidates] = useState<string[]>();
  const [typed, setTyped] = useState("");
  const [picked, setPicked] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string>();
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    api.projects
      .candidates()
      .then((list) => live && setCandidates(list))
      .catch(() => live && setCandidates([]));
    return () => {
      live = false;
    };
  }, []);

  const close = useRef(onClose);
  close.current = onClose;
  // Esc closes, and focus starts inside the dialog and comes back where it was.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      before?.focus?.();
    };
  }, []);

  // The confirm step starts on its main button; going back starts on the path again.
  useEffect(() => {
    box.current?.querySelector<HTMLElement>(picked ? "[data-confirm]" : "#project-path")?.focus();
  }, [picked]);

  const add = async () => {
    if (!picked) return;
    setAdding(true);
    setError(undefined);
    try {
      const project = await api.projects.add(picked);
      onClose();
      navigate({ page: "project", folder: project.folder, tab: "tasks" });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't add the project");
      setAdding(false);
    }
  };
  const next = (e: FormEvent) => {
    e.preventDefault();
    if (typed.trim()) setPicked(typed.trim());
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-6">
      <button
        type="button"
        aria-label="Close"
        tabIndex={-1}
        className="absolute inset-0 cursor-default"
        onClick={onClose}
      />
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-project-title"
        className="relative flex max-h-[85dvh] w-full max-w-lg flex-col gap-4 overflow-y-auto rounded-t-2xl border border-zinc-200 bg-white p-5 shadow-xl sm:rounded-2xl dark:border-zinc-800 dark:bg-zinc-950"
      >
        <h2 id="add-project-title" className="text-lg font-semibold tracking-tight">
          {picked ? `Add ${folderName(picked)}?` : "Add a project"}
        </h2>
        {picked ? (
          <>
            <code className="block rounded-lg bg-zinc-100 px-3 py-2 font-mono text-xs break-all dark:bg-zinc-900">
              {picked}
            </code>
            <p className="text-sm text-zinc-600 dark:text-zinc-300">
              Agents will be able to change files in this folder and run commands there. Commands
              from a chat still ask you first, and coding tasks work in copies until you merge.
            </p>
            {error && (
              <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">
                {error}
              </p>
            )}
            <div className="flex gap-2">
              <Button data-confirm variant="primary" disabled={adding} onClick={() => void add()}>
                {adding ? "Adding…" : "Add project"}
              </Button>
              <Button
                disabled={adding}
                onClick={() => {
                  setPicked(undefined);
                  setError(undefined);
                }}
              >
                Back
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="text-sm text-zinc-500 dark:text-zinc-400">
              Git projects in your home folder. Pick one, or type its path.
            </p>
            {candidates === undefined ? (
              <p className="text-sm text-zinc-500 dark:text-zinc-400">Looking for projects…</p>
            ) : candidates.length === 0 ? (
              <p className="text-sm text-zinc-500 dark:text-zinc-400">
                No new git projects found near the top of your home folder.
              </p>
            ) : (
              <ul
                aria-label="Projects found"
                className="max-h-72 divide-y divide-zinc-200 overflow-y-auto rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800"
              >
                {candidates.map((folder) => (
                  <li key={folder}>
                    <button
                      type="button"
                      onClick={() => setPicked(folder)}
                      className="w-full px-3 py-2 text-left hover:bg-zinc-50 dark:hover:bg-zinc-900"
                    >
                      <span className="block text-sm font-medium">{folderName(folder)}</span>
                      <span className="block truncate font-mono text-xs text-zinc-500 dark:text-zinc-400">
                        {folder}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <form onSubmit={next} className="flex gap-2">
              <label htmlFor="project-path" className="sr-only">
                Project path
              </label>
              <input
                id="project-path"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder="~/code/my-app"
                autoComplete="off"
                spellCheck={false}
                className="min-w-0 flex-1 rounded-lg border border-zinc-300 bg-white px-3 py-1.5 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-900"
              />
              <Button type="submit" disabled={!typed.trim()}>
                Next
              </Button>
            </form>
            <Button className="self-start" onClick={onClose}>
              Cancel
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
