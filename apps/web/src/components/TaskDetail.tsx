import { useState } from "react";
import { api } from "../api";
import { useStore } from "../hooks";
import { folderName, navigate, openChat } from "../routes";
import type { TaskView, Verdict } from "../types";
import { ApprovalCard } from "./ApprovalCard";
import { Markdown } from "./Markdown";
import {
  Button,
  NoReviewBadge,
  RanWithoutAsking,
  SameAiBadge,
  StatusBadge,
  taskTitle,
  VendorDot,
  vendorName,
} from "./ui";

export function TaskDetail({ task }: { task: TaskView }) {
  const approvals = useStore((s) => s.approvals).filter((a) => a.taskId === task.id);
  const [cancelError, setCancelError] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const running = task.status === "working" || task.status === "needs_you";
  const lastVerdict = task.verdicts.at(-1);
  const sameAi = task.doer === task.reviewer;

  return (
    <article className="mx-auto max-w-3xl space-y-6">
      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 text-sm text-zinc-500 dark:text-zinc-400">
          <StatusBadge status={task.status} />
          <span className="flex items-center gap-1.5">
            <VendorDot vendor={task.doer} /> {vendorName[task.doer]} did it
          </span>
          {task.noReview ? (
            <NoReviewBadge answer />
          ) : (
            <>
              <span aria-hidden>·</span>
              <span className="flex items-center gap-1.5">
                <VendorDot vendor={task.reviewer} /> {vendorName[task.reviewer]} checked it
                {sameAi && " in a fresh session"}
              </span>
              {sameAi && <SameAiBadge />}
            </>
          )}
          {task.project && (
            <>
              <span aria-hidden>·</span>
              <button
                type="button"
                onClick={() =>
                  task.project && navigate({ page: "project", folder: task.project, tab: "tasks" })
                }
                className="underline-offset-2 hover:underline"
              >
                {folderName(task.project)}
              </button>
            </>
          )}
          {running && (
            <Button
              variant="danger"
              className="ml-auto h-8"
              disabled={stopping}
              onClick={() => {
                setStopping(true);
                api.cancelTask(task.id).catch((e: Error) => {
                  setCancelError(e.message);
                  setStopping(false);
                });
              }}
            >
              {stopping ? "Stopping…" : "Stop"}
            </Button>
          )}
        </div>
        <h1 className="text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">
          {taskTitle(task)}
        </h1>
        {cancelError && (
          <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
            {cancelError}
          </p>
        )}
      </header>

      {approvals.map((approval) => (
        <ApprovalCard key={approval.id} approval={approval} />
      ))}

      <RanWithoutAsking list={task.approved ?? []} reviewer={task.reviewer} />

      {running && approvals.length === 0 && (
        <p className="flex items-center gap-2 text-sm text-zinc-500 dark:text-zinc-400">
          <span className="size-2 animate-pulse rounded-full bg-sky-500" /> Working on it…
        </p>
      )}

      {task.status === "done" && task.result && (
        <section className="space-y-2">
          <Answer text={task.result} />
          {lastVerdict && lastVerdict.verdict !== "pass" ? (
            <>
              <p className="text-sm">
                {sameAi ? "A fresh review" : vendorName[task.reviewer]} found problems with this
                answer:
              </p>
              <Issues verdict={lastVerdict} />
            </>
          ) : (
            lastVerdict && (
              <VerdictNote verdict={lastVerdict} rounds={task.verdicts.length} sameAi={sameAi} />
            )
          )}
          {task.noReview && <DoubleCheck task={task} />}
        </section>
      )}

      {task.status === "disputed" && task.result && (
        <section className="space-y-3">
          <p className="text-sm">
            {sameAi ? "The fresh review" : vendorName[task.reviewer]} still disagrees after one
            revision. Both versions are below; you decide.
          </p>
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <h3 className="mb-2 text-xs font-semibold tracking-wide text-zinc-500 dark:text-zinc-400 uppercase">
                First version
              </h3>
              <Answer text={task.original ?? ""} />
            </div>
            <div>
              <h3 className="mb-2 text-xs font-semibold tracking-wide text-zinc-500 dark:text-zinc-400 uppercase">
                Revised
              </h3>
              <Answer text={task.result} />
            </div>
          </div>
          {lastVerdict && <Issues verdict={lastVerdict} />}
        </section>
      )}

      {(task.status === "failed" || task.status === "cancelled") && <Stopped task={task} />}

      <footer className="text-xs text-zinc-500 dark:text-zinc-400">
        {(task.usage.inputTokens + task.usage.outputTokens).toLocaleString()} tokens used
      </footer>
    </article>
  );
}

/** A chat that ended without an answer: why, and asking the same thing again in one press. */
function Stopped({ task }: { task: TaskView }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const again = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const chat = await api.createTask(
        task.ask,
        task.doer,
        task.project,
        task.noReview ? "auto" : "always",
      );
      openChat(chat);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't start the chat");
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3 rounded-xl bg-zinc-100 p-4 text-sm text-zinc-700 dark:bg-zinc-900 dark:text-zinc-300">
      <p>
        {task.status === "cancelled"
          ? "You stopped it."
          : `It stopped before an answer came back.${task.error ? ` ${task.error}` : ""}`}
      </p>
      <Button disabled={busy} onClick={() => void again()}>
        {busy ? "Starting…" : "Ask again"}
      </Button>
      {error && (
        <p role="alert" className="text-rose-600 dark:text-rose-400">
          {error}
        </p>
      )}
    </div>
  );
}

function Answer({ text }: { text: string }) {
  return (
    <div className="rounded-2xl border border-zinc-200 bg-white p-4 text-[15px] leading-7 [overflow-wrap:anywhere] dark:border-zinc-800 dark:bg-zinc-900">
      <Markdown text={text} />
    </div>
  );
}

function VerdictNote({
  verdict,
  rounds,
  sameAi,
}: {
  verdict: Verdict;
  rounds: number;
  sameAi: boolean;
}) {
  return (
    <p className="text-sm text-emerald-700 dark:text-emerald-400">
      {sameAi ? "Checked in a fresh session" : "Checked by the other model"}
      {rounds > 1 ? " after one revision" : ""} · {Math.round(verdict.confidence * 100)}% confident
    </p>
  );
}

/** An answer no AI reviewed, to save tokens: one press has one review it now. */
function DoubleCheck({ task }: { task: TaskView }) {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string>();
  const sameAi = task.doer === task.reviewer;
  const busy = asking || Boolean(task.checking);
  const check = async () => {
    setAsking(true);
    setError(undefined);
    try {
      await api.checkTask(task.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't start the double-check");
    } finally {
      setAsking(false);
    }
  };
  const problem = error ?? task.checkError;
  return (
    <div className="flex flex-wrap items-center gap-3 pt-1">
      <Button disabled={busy} onClick={() => void check()}>
        {busy
          ? "Double-checking…"
          : sameAi
            ? "Double-check in a fresh session"
            : `Double-check with ${vendorName[task.reviewer]}`}
      </Button>
      <span className="text-xs text-zinc-500 dark:text-zinc-400">
        {busy
          ? `${vendorName[task.reviewer]} is reading the answer and what it rested on.`
          : "No AI reviewed this answer, to save tokens. One review now, if you want one."}
      </span>
      {problem && (
        <p role="alert" className="w-full text-sm text-rose-600 dark:text-rose-400">
          The double-check didn't finish: {problem}
        </p>
      )}
    </div>
  );
}

function Issues({ verdict }: { verdict: Verdict }) {
  return (
    <ul className="space-y-2 rounded-xl bg-rose-50 p-4 text-sm dark:bg-rose-950/30">
      {verdict.issues.map((issue, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: issues are a fixed list that never reorders
        <li key={i}>
          <span className="font-medium">{issue.claim}: </span>
          {issue.problem}
        </li>
      ))}
    </ul>
  );
}
