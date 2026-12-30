import { useState } from "react";
import { api } from "../api";
import type { ApprovalView } from "../types";
import { Button } from "./ui";

/** A plain account of what the action does, for the tools Crosswise knows. */
export function describeAction(tool: string, input: unknown): { title: string; text?: string } {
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
  return { title: `Approve ${tool}?` };
}

/** A write waiting for the person, shown with the other vendor's review of it. */
export function ApprovalCard({ approval }: { approval: ApprovalView }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { verdict } = approval;
  const action = describeAction(approval.tool, approval.input);

  async function answer(approved: boolean) {
    setBusy(true);
    setError(undefined);
    try {
      await api.answer(approval.id, approved);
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
      {action.text !== undefined ? (
        <blockquote className="mt-2 max-h-48 overflow-auto rounded-lg bg-white/70 p-3 text-sm whitespace-pre-wrap dark:bg-black/30">
          {action.text}
        </blockquote>
      ) : (
        <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-white/70 p-3 font-mono text-xs dark:bg-black/30">
          {JSON.stringify(approval.input, null, 2)}
        </pre>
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
      <div className="mt-4 flex gap-2">
        <Button variant="primary" disabled={busy} onClick={() => void answer(true)}>
          Approve
        </Button>
        <Button disabled={busy} onClick={() => void answer(false)}>
          Decline
        </Button>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-sm text-rose-600 dark:text-rose-400">
          {error}
        </p>
      )}
    </section>
  );
}
