import { useCallback, useEffect, useState } from "react";
import { api, RESTARTED, waitForRestart } from "../api";
import type { AiChoice, AiId, AiRoute, AiSide, AiView } from "../types";
import { Button, VendorDot } from "./ui";

const ROUTES: Record<AiId, Array<{ route: AiRoute; label: string; hint?: string }>> = {
  claude: [
    {
      route: "subscription",
      label: "Claude subscription",
      hint: "Your Pro or Max plan, through Claude Code signed in on this computer.",
    },
    { route: "key", label: "Anthropic API key", hint: "Paid for each use, billed to the key." },
    { route: "off", label: "Off" },
  ],
  gpt: [
    {
      route: "subscription",
      label: "ChatGPT plan",
      hint: "Your ChatGPT plan, through Codex signed in on this computer.",
    },
    { route: "key", label: "OpenAI API key", hint: "Paid for each use, billed to the key." },
    { route: "off", label: "Off" },
  ],
};
const NAME: Record<AiId, string> = { claude: "Claude", gpt: "GPT" };
const KEY_NAME: Record<AiId, string> = { claude: "Anthropic API key", gpt: "OpenAI API key" };

type Draft = Record<AiId, { route: AiRoute; key: string }>;
const draftOf = (view: AiView): Draft =>
  Object.fromEntries(
    view.sides.map((side) => [side.id, { route: side.next ?? side.route, key: "" }]),
  ) as Draft;

/**
 * Which AIs Crosswise uses and how each reaches its model, each checked live with the fix when
 * it doesn't work. A change is saved, then Crosswise restarts to use it.
 */
export function AiSettings() {
  const [view, setView] = useState<AiView & { here: boolean }>();
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<"checking" | "saving" | "restarting">();
  const [stuck, setStuck] = useState(false);

  const load = useCallback(async () => {
    setBusy("checking");
    try {
      const next = await api.ai();
      if (!Array.isArray(next.sides)) throw new Error("Couldn't check your AIs");
      setView(next);
      setDraft(draftOf(next));
      setError(undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't check your AIs");
    } finally {
      setBusy(undefined);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const restart = async () => {
    setBusy("restarting");
    setStuck(false);
    try {
      await api.restart();
      if (!(await waitForRestart())) {
        setStuck(true);
        setBusy(undefined);
        return;
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't restart Crosswise");
      setBusy(undefined);
      return;
    }
    window.dispatchEvent(new Event(RESTARTED));
    await load();
  };

  const save = async () => {
    if (!view || !draft) return;
    const choice: AiChoice = {};
    for (const side of view.sides) {
      if (side.fixedBy) continue;
      const { route, key } = draft[side.id];
      choice[side.id] = { route, ...(key.trim() ? { key } : {}) };
    }
    setBusy("saving");
    setError(undefined);
    try {
      setView(await api.saveAi(choice));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't save");
      setBusy(undefined);
      return;
    }
    await restart();
  };

  if (!view || !draft) {
    return (
      <section aria-label="Your AIs" className="space-y-3">
        <h2 className="text-sm font-medium">Your AIs</h2>
        {error ? (
          <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">
            {error}
          </p>
        ) : (
          <p className="text-sm text-zinc-500 dark:text-zinc-400">Checking your AIs…</p>
        )}
      </section>
    );
  }

  const canChange = view.here && view.canRestart;
  const changed = view.sides.some(
    (side) =>
      !side.fixedBy &&
      (draft[side.id].route !== (side.next ?? side.route) || draft[side.id].key.trim() !== ""),
  );
  const waiting = view.sides.some((side) => side.next !== undefined);
  const allOff = view.sides.every((side) => draft[side.id].route === "off");

  return (
    <section aria-labelledby="ai-heading" className="space-y-4">
      <div className="space-y-1">
        <h2 id="ai-heading" className="text-sm font-medium">
          Your AIs
        </h2>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Crosswise works with Claude, GPT or both. With both, each one checks the other's work.
          With one, it checks its own work in a fresh session.
        </p>
      </div>

      {busy === "restarting" ? (
        <p role="status" className="rounded-xl bg-sky-500/10 p-4 text-sm">
          Restarting Crosswise to use your AIs. This page carries on by itself.
        </p>
      ) : (
        <div className="space-y-3">
          {view.sides.map((side) => (
            <SideCard
              key={side.id}
              side={side}
              draft={draft[side.id]}
              disabled={!canChange || Boolean(side.fixedBy) || busy !== undefined}
              onChange={(value) => setDraft({ ...draft, [side.id]: value })}
            />
          ))}
        </div>
      )}

      {stuck && (
        <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">
          Crosswise hasn't come back after a minute. Look at the terminal where you ran pnpm start.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">
          {error}
        </p>
      )}
      {!view.here && (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          You can change these on the computer that runs Crosswise.
        </p>
      )}
      {view.here && !view.canRestart && (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Crosswise wasn't started with pnpm start, so it can't change these itself. Start it with
          pnpm start to choose here, or set them in its environment, as the README says.
        </p>
      )}

      {busy !== "restarting" && (
        <div className="flex flex-wrap items-center gap-3">
          {canChange && changed && (
            <Button variant="primary" disabled={busy !== undefined || allOff} onClick={save}>
              {busy === "saving" ? "Saving…" : "Save and restart"}
            </Button>
          )}
          {canChange && !changed && waiting && (
            <Button variant="primary" disabled={busy !== undefined} onClick={restart}>
              Restart to use it
            </Button>
          )}
          <Button disabled={busy !== undefined} onClick={() => void load()}>
            {busy === "checking" ? "Checking…" : "Check again"}
          </Button>
          {canChange && (changed || waiting) && (
            <p className="min-w-0 flex-1 text-xs text-zinc-500 dark:text-zinc-400">
              {allOff
                ? "Keep at least one AI on."
                : "Crosswise restarts in a few seconds to use it. Commands running in Terminal stop, and a running task starts again."}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function SideCard({
  side,
  draft,
  disabled,
  onChange,
}: {
  side: AiSide;
  draft: { route: AiRoute; key: string };
  disabled: boolean;
  onChange: (value: { route: AiRoute; key: string }) => void;
}) {
  const name = NAME[side.id];
  const state =
    side.route === "off"
      ? { label: "Off", style: "bg-zinc-500/10 text-zinc-600 dark:text-zinc-400" }
      : side.check?.ok
        ? { label: "Working", style: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" }
        : { label: "Needs a fix", style: "bg-amber-500/15 text-amber-800 dark:text-amber-300" };
  const group = `ai-${side.id}`;
  return (
    <fieldset
      disabled={disabled}
      className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800"
    >
      <legend className="sr-only">How Crosswise reaches {name}</legend>
      <div className="flex items-center gap-2">
        <VendorDot vendor={side.id === "claude" ? "anthropic" : "openai"} />
        <span className="font-medium">{name}</span>
        <span className={`ml-auto rounded-full px-2 py-0.5 text-xs font-medium ${state.style}`}>
          {state.label}
        </span>
      </div>
      {side.check && (
        <div className="space-y-1 text-sm">
          <p>{side.check.detail}</p>
          {side.check.fix && <p className="text-zinc-600 dark:text-zinc-300">{side.check.fix}</p>}
        </div>
      )}
      {side.fixedBy ? (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Set by {side.fixedBy} in the environment Crosswise starts with. Change it there.
        </p>
      ) : (
        <div className="space-y-2">
          {ROUTES[side.id].map((option) => (
            <label key={option.route} className="flex items-start gap-3 text-sm">
              <input
                type="radio"
                name={group}
                value={option.route}
                checked={draft.route === option.route}
                onChange={() => onChange({ ...draft, route: option.route })}
                className="mt-1 accent-zinc-900 dark:accent-zinc-100"
              />
              <span>
                <span className="font-medium">{option.label}</span>
                {option.hint && (
                  <span className="block text-zinc-500 dark:text-zinc-400">{option.hint}</span>
                )}
              </span>
            </label>
          ))}
          {draft.route === "key" && (
            <div className="space-y-1 pl-7">
              <label htmlFor={`${group}-key`} className="text-sm font-medium">
                {KEY_NAME[side.id]}
              </label>
              <input
                id={`${group}-key`}
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={draft.key}
                onChange={(e) => onChange({ ...draft, key: e.target.value })}
                placeholder={
                  side.savedKey ? `Saved key ending in ${side.savedKey}` : "Paste the key"
                }
                className="h-9 w-full max-w-sm rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              />
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {side.savedKey
                  ? "Paste a new key to replace the saved one."
                  : "Kept on this computer only, readable by you alone."}
              </p>
            </div>
          )}
          {side.next && (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Saved: {ROUTES[side.id].find((o) => o.route === side.next)?.label} after the next
              restart.
            </p>
          )}
        </div>
      )}
    </fieldset>
  );
}
