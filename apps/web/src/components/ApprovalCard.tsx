import { useState } from "react";
import type { RememberHow } from "../api";
import { api } from "../api";
import type { ApprovalView } from "../types";
import { Button } from "./ui";

/** Characters that don't show, or that reorder what's shown, so a command can look like another. */
const HIDDEN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are exactly what it looks for
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u00ad\u061c\u180e\u2028\u2029]|\udb40[\udc00-\udc7f]/;

/** A plain account of what the action does, for the tools Crosswise knows. */
export function describeAction(
  tool: string,
  input: unknown,
  folder?: string,
): { title: string; text?: string; code?: string; purpose?: string } {
  const value = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  if (
    tool === "github_comment" &&
    typeof value.repo === "string" &&
    typeof value.number === "number" &&
    typeof value.body === "string"
  ) {
    return { title: `Post this comment on ${value.repo} #${value.number}?`, text: value.body };
  }
  if ((tool === "run_command" || tool === "start_process") && typeof value.command === "string") {
    const where = folder ?? (typeof value.cwd === "string" ? value.cwd : "the project folder");
    const verb = tool === "run_command" ? "Run this command" : "Start this process";
    const purpose = typeof value.purpose === "string" ? value.purpose.trim().slice(0, 200) : "";
    return { title: `${verb} in ${where}?`, code: value.command, ...(purpose ? { purpose } : {}) };
  }
  return { title: `Approve ${tool}?` };
}

/** A write waiting for the person, shown with the other vendor's review of it. */
export function ApprovalCard({ approval }: { approval: ApprovalView }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { verdict } = approval;
  const { standing } = approval;
  const action = describeAction(approval.tool, approval.input, standing?.folder);
  const projectName =
    (standing?.project ?? standing?.folder ?? "").split("/").filter(Boolean).at(-1) ??
    "this project";

  const [choosing, setChoosing] = useState(false);

  async function answer(approved: boolean, remember: false | RememberHow = false) {
    setBusy(true);
    setError(undefined);
    try {
      await api.answer(approval.id, approved, remember);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send your answer");
      setBusy(false);
    }
  }

  return (
    <section
      aria-label={`Approve ${approval.tool}`}
      className="rounded-2xl border border-amber-300/70 bg-amber-50 p-4 dark:border-amber-800/60 dark:bg-amber-950/30"
    >
      <h3 className="text-sm font-semibold">{action.title}</h3>
      {action.purpose && (
        <p className="mt-1 text-sm text-zinc-700 dark:text-zinc-300">
          <span className="text-zinc-500 dark:text-zinc-400">What it's for, as the AI says: </span>
          {action.purpose}
        </p>
      )}
      {action.code !== undefined ? (
        <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-zinc-950 p-3 font-mono text-[13px] whitespace-pre-wrap text-zinc-100 [overflow-wrap:anywhere]">
          <span aria-hidden className="text-zinc-500 select-none">
            {"$ "}
          </span>
          {action.code}
        </pre>
      ) : action.text !== undefined ? (
        <blockquote className="mt-2 max-h-48 overflow-auto rounded-lg bg-white/70 p-3 text-sm whitespace-pre-wrap dark:bg-black/30">
          {action.text}
        </blockquote>
      ) : (
        <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-white/70 p-3 font-mono text-xs dark:bg-black/30">
          {JSON.stringify(approval.input, null, 2)}
        </pre>
      )}
      {action.code !== undefined && HIDDEN.test(action.code) && (
        <p role="alert" className="mt-2 text-sm font-medium text-rose-700 dark:text-rose-300">
          This command has hidden characters, so it may not be what it looks like.
        </p>
      )}
      <div className="mt-3 text-sm">
        {verdict ? (
          <p>
            <span className="font-medium">Second opinion: </span>
            {verdict.verdict === "pass"
              ? "looks right"
              : `${verdict.verdict}, ${verdict.issues.length} issue(s)`}
          </p>
        ) : (
          <p className="text-zinc-600 dark:text-zinc-400">
            Second opinion unavailable{approval.reviewError ? `: ${approval.reviewError}` : ""}
          </p>
        )}
        {verdict && verdict.issues.length > 0 && (
          <ul className="mt-1 list-disc space-y-1 pl-5 text-zinc-700 dark:text-zinc-300">
            {verdict.issues.map((issue, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: issues are a fixed list that never reorders
              <li key={i}>{issue.problem}</li>
            ))}
          </ul>
        )}
      </div>
      {choosing && standing && !standing.risk ? (
        <AlwaysAllow
          command={action.code ?? ""}
          pattern={standing.pattern}
          projectName={projectName}
          busy={busy}
          onSave={(how) => void answer(true, how)}
          onBack={() => setChoosing(false)}
        />
      ) : (
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="primary" disabled={busy} onClick={() => void answer(true)}>
            {standing ? "Allow once" : "Approve"}
          </Button>
          {standing && !standing.risk && (
            <Button disabled={busy} onClick={() => setChoosing(true)}>
              Always allow…
            </Button>
          )}
          <Button disabled={busy} onClick={() => void answer(false)}>
            {standing ? "Deny" : "Decline"}
          </Button>
        </div>
      )}
      {standing?.risk && (
        <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">
          This command always asks, because {standing.risk}.
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-rose-600 dark:text-rose-400">
          {error}
        </p>
      )}
    </section>
  );
}

/**
 * Saving a standing yes: this exact command or its pattern, in this project or all of them. It
 * starts on the narrowest, and says what each choice lets run.
 */
function AlwaysAllow({
  command,
  pattern,
  projectName,
  busy,
  onSave,
  onBack,
}: {
  command: string;
  pattern: string | undefined;
  projectName: string;
  busy: boolean;
  onSave: (how: RememberHow) => void;
  onBack: () => void;
}) {
  const [usePattern, setUsePattern] = useState(false);
  const [everywhere, setEverywhere] = useState(false);
  const radio = "mt-0.5 accent-zinc-900 dark:accent-zinc-100";
  return (
    <div className="mt-4 space-y-3 rounded-xl border border-amber-300/70 bg-white p-3 text-sm dark:border-amber-800/60 dark:bg-zinc-900">
      <fieldset className="space-y-1.5">
        <legend className="font-medium">What runs without asking</legend>
        <label className="flex items-start gap-2">
          <input
            type="radio"
            name="what"
            className={radio}
            checked={!usePattern}
            onChange={() => setUsePattern(false)}
          />
          <span>
            Exactly <code className="font-mono text-[13px]">{command}</code>
          </span>
        </label>
        {pattern && (
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name="what"
              className={radio}
              checked={usePattern}
              onChange={() => setUsePattern(true)}
            />
            <span>
              Any <code className="font-mono text-[13px]">{pattern}</code>, with other words after
              it. Pipes, redirects, deleting, installs and places outside the project still ask.
            </span>
          </label>
        )}
      </fieldset>
      <fieldset className="space-y-1.5">
        <legend className="font-medium">Where</legend>
        <label className="flex items-start gap-2">
          <input
            type="radio"
            name="where"
            className={radio}
            checked={!everywhere}
            onChange={() => setEverywhere(false)}
          />
          <span>In {projectName}</span>
        </label>
        <label className="flex items-start gap-2">
          <input
            type="radio"
            name="where"
            className={radio}
            checked={everywhere}
            onChange={() => setEverywhere(true)}
          />
          <span>In all projects, including ones you add later</span>
        </label>
      </fieldset>
      <p className="text-xs text-zinc-600 dark:text-zinc-400">
        It runs what the project's files say at that time. Remove it any time in Settings.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={busy}
          onClick={() => onSave({ pattern: usePattern, everywhere })}
        >
          Allow and save
        </Button>
        <Button disabled={busy} onClick={onBack}>
          Back
        </Button>
      </div>
    </div>
  );
}
