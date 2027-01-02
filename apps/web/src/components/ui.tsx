import type { KeyboardEvent, ReactNode } from "react";
import type { TaskStatus, TaskView, Vendor } from "../types";

export const vendorName: Record<Vendor, string> = { anthropic: "Claude", openai: "GPT" };

export function VendorDot({ vendor }: { vendor: Vendor }) {
  return (
    <span
      aria-hidden
      className={`inline-block size-2 shrink-0 rounded-full ${vendor === "anthropic" ? "bg-claude" : "bg-gpt"}`}
    />
  );
}

const statusStyle: Record<TaskStatus, { label: string; className: string }> = {
  working: { label: "Working", className: "bg-sky-500/10 text-sky-700 dark:text-sky-300" },
  needs_you: {
    label: "Needs you",
    className: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  },
  done: { label: "Checked", className: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" },
  disputed: { label: "AIs disagree", className: "bg-rose-500/10 text-rose-700 dark:text-rose-300" },
  failed: { label: "Failed", className: "bg-rose-500/10 text-rose-700 dark:text-rose-300" },
  cancelled: { label: "Cancelled", className: "bg-zinc-500/10 text-zinc-600 dark:text-zinc-400" },
};

export function StatusBadge({ status }: { status: TaskStatus }) {
  const { label, className } = statusStyle[status];
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${className}`}>
      {label}
    </span>
  );
}

export function Button({
  children,
  variant = "secondary",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "danger";
  children: ReactNode;
}) {
  const styles = {
    primary:
      "bg-zinc-900 text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white",
    secondary:
      "border border-zinc-300 bg-white hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800",
    danger:
      "border border-rose-300 text-rose-700 hover:bg-rose-50 dark:border-rose-800 dark:text-rose-300 dark:hover:bg-rose-950",
  }[variant];
  return (
    <button
      type="button"
      {...props}
      className={`inline-flex h-9 items-center justify-center gap-2 rounded-lg px-3 text-sm font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 ${styles} ${props.className ?? ""}`}
    >
      {children}
    </button>
  );
}

export const relativeTime = (at: number, now = Date.now()) => {
  const seconds = Math.round((now - at) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} h ago` : new Date(at).toLocaleDateString();
};

/** How a task is named in lists and headings: a brief by what it is, others by their ask. */
export const taskTitle = (task: Pick<TaskView, "ask" | "origin">) =>
  task.origin === "brief" ? "Morning brief" : task.ask;

export function Chip({
  children,
  tone = "zinc",
}: {
  children: ReactNode;
  tone?: "zinc" | "amber" | "sky" | "green";
}) {
  const tones = {
    zinc: "bg-zinc-500/10 text-zinc-700 dark:text-zinc-300",
    amber: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
    sky: "bg-sky-500/10 text-sky-700 dark:text-sky-300",
    green: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  };
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${tones[tone]}`}
    >
      {children}
    </span>
  );
}

/** Marks work nobody reviewed, as the person chose, so it's never taken for checked work. */
export function NoReviewBadge({ answer = false, note }: { answer?: boolean; note?: string }) {
  return (
    <span
      title={
        note ??
        (answer
          ? "No AI reviewed this answer, to save tokens. Double-check asks for one review."
          : "No AI reviewed this change. Its tests still ran.")
      }
    >
      <Chip tone="amber">Not reviewed</Chip>
    </span>
  );
}

/** Marks work the same AI reviewed, so it's never taken for a check by the other one. */
export function SameAiBadge() {
  return (
    <span title="The same AI checked its own work in a fresh session. A second AI would catch more.">
      <Chip tone="amber">Same-AI review</Chip>
    </span>
  );
}

/** A touch screen's keyboard has no Shift+Enter, so there Enter adds a line and the button sends. */
export const onTouchScreen = (): boolean =>
  typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

/**
 * True for the Enter that sends a box: not Shift+Enter, which adds a line, and not the Enter that
 * confirms a word being typed with an input method (Hindi, Japanese, ...), which Safari marks only
 * with key code 229. Cmd or Ctrl+Enter sends everywhere, a touch screen too.
 */
export function sendsOnEnter(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
  if (e.key !== "Enter" || e.shiftKey || e.altKey) return false;
  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return false;
  return e.metaKey || e.ctrlKey || !onTouchScreen();
}

/** Commands that ran without asking, by the project's approvals: who let each run, and why. */
export function RanWithoutAsking({
  list,
  reviewer,
}: {
  list: ReadonlyArray<{ command: string; by: "reviewer" | "trusted"; purpose?: string }>;
  reviewer: Vendor;
}) {
  if (list.length === 0) return null;
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-zinc-600 dark:text-zinc-400">
        {list.length === 1 ? "1 command" : `${list.length} commands`} ran without asking
      </summary>
      <ul className="mt-2 space-y-2">
        {list.map((entry, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the same command can run twice.
          <li key={i} className="space-y-0.5">
            <code className="block font-mono text-[13px] [overflow-wrap:anywhere]">
              {entry.command}
            </code>
            <span className="block text-xs text-zinc-500 dark:text-zinc-400">
              {entry.by === "reviewer"
                ? `${vendorName[reviewer]} found it safe (Auto)`
                : "The project is Trusted"}
              {entry.purpose ? ` · The AI said: ${entry.purpose.slice(0, 200)}` : ""}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}
