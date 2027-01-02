import {
  Component,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { api } from "../api";
import { useStore } from "../hooks";
import { navigate } from "../routes";
import {
  type Desk,
  deskStatus,
  deskSummary,
  firstLine,
  office as officeFrom,
  type Rester,
  restStatus,
  restSummary,
  tokens,
} from "../scene/office";
import { floorFor } from "../scene/officeLayout";
import type { Vendor } from "../types";
import { taskTitle, VendorDot, vendorName } from "./ui";

const OfficeScene = lazy(() => import("../scene/OfficeScene"));

let webglSupport: boolean | undefined;
/** Checks once per page, and gives the test context back so it doesn't count against the limit. */
function supportsWebGL(): boolean {
  if (webglSupport !== undefined) return webglSupport;
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    webglSupport = Boolean(gl);
  } catch {
    webglSupport = false;
  }
  return webglSupport;
}

/** For tests: forget the cached answer. */
export function resetWebGLCheck() {
  webglSupport = undefined;
}

function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia?.(query);
      list?.addEventListener("change", onChange);
      return () => list?.removeEventListener("change", onChange);
    },
    () => window.matchMedia?.(query).matches ?? false,
  );
}

/** The time now, read again every half minute, for "Done 3 minutes ago" and the couch. */
function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

/** Shows the list when the 3D view can't load or draw. */
class SceneBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

const TONE = {
  working: "bg-sky-400",
  checking: "bg-amber-400",
  fixing: "bg-amber-400",
  testing: "bg-sky-400",
  waiting: "bg-amber-400",
  rest: "bg-green-400",
} as const;

type Picked = { kind: "desk"; desk: Desk } | { kind: "rest"; rest: Rester };

/** The live office: one desk per running task, the AIs at work, and a card on a click. */
export function LiveView({
  onOpenTask,
  models,
}: {
  onOpenTask: (taskId: string) => void;
  models?: Vendor[] | undefined;
}) {
  const agents = useStore((s) => s.agents);
  const tasks = useStore((s) => s.tasks);
  const queue = useStore((s) => s.queue);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const dark = useMediaQuery("(prefers-color-scheme: dark)");
  const webgl = useMemo(supportsWebGL, []);
  const now = useNow();
  const [selected, setSelected] = useState<string>();
  const anchors = useRef(new Map<string, HTMLElement>());

  const office = useMemo(
    () =>
      officeFrom({
        agents,
        tasks,
        queue: queue?.items ?? [],
        ...(queue ? { taskTokens: queue.limits.taskTokens } : {}),
        titles: new Map(tasks.map((t) => [t.id, firstLine(taskTitle(t))])),
        now,
      }),
    [agents, tasks, queue, now],
  );
  const floor = useMemo(() => floorFor(office.desks.length), [office.desks.length]);
  const picked = useMemo((): Picked | undefined => {
    const desk = office.desks.find((x) => x.taskId === selected);
    if (desk) return { kind: "desk", desk };
    const rest = office.resting.find((x) => x.taskId === selected);
    return rest ? { kind: "rest", rest } : undefined;
  }, [office, selected]);
  const anchorKey = [
    ...office.desks.flatMap((d) => [`desk:${d.taskId}`, `note:${d.taskId}:${d.phase}`]),
    ...office.resting.map((r) => `rest:${r.taskId}`),
  ].join(" ");
  const used = office.desks.reduce((n, d) => n + d.tokens, 0);
  const one = models?.length === 1 ? models[0] : undefined;
  const empty = office.desks.length + office.resting.length === 0;
  const stoppable = (id: string) =>
    Boolean(queue?.items.some((q) => q.id === id) || tasks.some((t) => t.id === id));

  const anchor = (key: string) => (el: HTMLElement | null) => {
    if (el) anchors.current.set(key, el);
    else anchors.current.delete(key);
  };
  const toggle = (id: string) => setSelected((s) => (s === id ? undefined : id));
  const notice = (text: string) => (
    <p className="flex h-full items-center justify-center p-6 text-center text-sm text-zinc-500 dark:text-zinc-400">
      {text}
    </p>
  );
  const float = (key: string, child: ReactNode) => (
    <div
      key={key}
      ref={anchor(key)}
      style={{ opacity: 0 }}
      className="absolute top-0 left-0 will-change-transform"
    >
      {child}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Live agents</h1>
        <p className="ml-auto text-sm text-zinc-500 dark:text-zinc-400">
          {office.desks.length === 0 ? (
            "Nobody working right now"
          ) : (
            <>
              <b className="font-semibold text-zinc-900 dark:text-zinc-100">
                {office.desks.length}
              </b>{" "}
              working · {tokens(used)} tokens
            </>
          )}
        </p>
      </header>
      <p className="text-sm text-zinc-500 dark:text-zinc-400">
        Your AIs at work, one desk per task. Click anyone to see what they're doing.
      </p>
      {one && (
        <p className="flex flex-wrap items-center gap-2 rounded-xl border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-800">
          <VendorDot vendor={one} />
          Only {vendorName[one]} is set up, so {vendorName[one]} checks its own work.
          <button
            type="button"
            onClick={() => navigate({ page: "settings" })}
            className="ml-auto min-h-8 font-medium underline underline-offset-4"
          >
            Add {vendorName[one === "anthropic" ? "openai" : "anthropic"]} in Settings
          </button>
        </p>
      )}
      <Legend />
      {/* On a phone the room is wider than tall, so the box keeps its shape with no empty band. */}
      <section
        aria-label="The office"
        className="relative aspect-[4/3] min-h-[300px] flex-none overflow-hidden rounded-2xl border border-zinc-200 bg-zinc-50 sm:aspect-auto sm:min-h-[420px] sm:flex-1 dark:border-zinc-800 dark:bg-zinc-950"
      >
        {webgl ? (
          <SceneBoundary
            fallback={notice("The office couldn't load. The list shows the same work.")}
          >
            <Suspense fallback={<div className="h-full animate-pulse" />}>
              <OfficeScene
                office={office}
                floor={floor}
                reducedMotion={reducedMotion}
                dark={dark}
                anchors={anchors}
                anchorKey={anchorKey}
                onSelect={toggle}
              />
            </Suspense>
            <div className="pointer-events-none absolute inset-0">
              {office.desks.map((desk, i) => [
                float(
                  `desk:${desk.taskId}`,
                  <Sign
                    n={i + 1}
                    title={desk.title}
                    status={deskStatus(desk)}
                    tone={TONE[desk.phase]}
                    pct={desk.tokenLimit ? desk.tokens / desk.tokenLimit : undefined}
                    picked={selected === desk.taskId}
                    onClick={() => toggle(desk.taskId)}
                  />,
                ),
                (desk.phase === "fixing" || desk.phase === "waiting") &&
                  float(
                    `note:${desk.taskId}`,
                    <Note
                      text={
                        desk.phase === "waiting"
                          ? "Waiting for your OK"
                          : desk.fixes[0]
                            ? `Must fix: ${desk.fixes[0]}`
                            : "Must fix"
                      }
                    />,
                  ),
              ])}
              {office.resting.map((rest, i) =>
                float(
                  `rest:${rest.taskId}`,
                  <Sign
                    n={office.desks.length + i + 1}
                    title={rest.title}
                    status={restStatus(rest, now)}
                    tone={TONE.rest}
                    picked={selected === rest.taskId}
                    onClick={() => toggle(rest.taskId)}
                  />,
                ),
              )}
            </div>
            {empty && <EmptyOffice />}
          </SceneBoundary>
        ) : (
          notice(
            "The office needs WebGL, which this browser can't provide. The list shows the same work.",
          )
        )}
        {picked && (
          <TaskCard
            key={selected}
            picked={picked}
            now={now}
            onClose={() => setSelected(undefined)}
            onOpen={onOpenTask}
            canStop={stoppable(selected ?? "")}
          />
        )}
      </section>
      <div className={webgl ? "lg:hidden" : ""}>
        <DeskList desks={office.desks} resting={office.resting} now={now} onPick={toggle} />
      </div>
    </div>
  );
}

function Sign({
  n,
  title,
  status,
  tone,
  pct,
  picked,
  onClick,
}: {
  n: number;
  title: string;
  status: string;
  tone: string;
  pct?: number | undefined;
  picked: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`${title}: ${status}`}
      aria-pressed={picked}
      className={`pointer-events-auto block -translate-x-1/2 -translate-y-full rounded-xl border bg-white text-left shadow-sm transition-colors hover:border-zinc-400 focus-visible:outline-2 focus-visible:outline-sky-500 dark:bg-zinc-900 dark:hover:border-zinc-500 ${picked ? "border-zinc-900 dark:border-zinc-100" : "border-zinc-200 dark:border-zinc-700"}`}
    >
      <span className="flex size-7 items-center justify-center text-xs font-bold sm:hidden">
        {n}
      </span>
      <span className="hidden w-56 flex-col gap-1 px-3 py-2 sm:flex">
        <span className="truncate text-[13px] font-semibold">{title}</span>
        <span className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
          <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${tone}`} />
          <span className="min-w-0 flex-1 truncate">{status}</span>
          {pct !== undefined && (
            <span
              aria-hidden
              className="h-1 w-9 shrink-0 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700"
            >
              <span
                className="block h-full bg-zinc-400"
                style={{ width: `${Math.min(100, Math.max(4, pct * 100))}%` }}
              />
            </span>
          )}
        </span>
      </span>
    </button>
  );
}

function Note({ text }: { text: string }) {
  return (
    <span className="block -translate-x-1/2 -translate-y-full rounded-lg border border-amber-500 bg-amber-100 px-2 py-1 text-xs font-semibold text-amber-900 shadow-sm">
      <span className="sm:hidden">!</span>
      <span className="hidden max-w-56 truncate sm:block">{text}</span>
    </span>
  );
}

function EmptyOffice() {
  return (
    <div className="absolute inset-0 flex items-center justify-center p-4">
      <div className="flex max-w-sm flex-col items-center gap-2 rounded-2xl border border-zinc-200 bg-white p-5 text-center shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
        <h2 className="text-base font-semibold">Nobody's working right now</h2>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Give a project a task and an AI sits down at a desk here. You'll see it work, hand the
          work over and get it checked.
        </p>
        <button
          type="button"
          onClick={() => navigate({ page: "home" })}
          className="mt-1 min-h-10 rounded-lg bg-zinc-900 px-3.5 text-sm font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900"
        >
          Go to projects
        </button>
      </div>
    </div>
  );
}

function TaskCard({
  picked,
  now,
  onClose,
  onOpen,
  canStop,
}: {
  picked: Picked;
  now: number;
  onClose: () => void;
  onOpen: (taskId: string) => void;
  canStop: boolean;
}) {
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const queue = useStore((s) => s.queue);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const desk = picked.kind === "desk" ? picked.desk : undefined;
  const rest = picked.kind === "rest" ? picked.rest : undefined;
  const taskId = desk?.taskId ?? rest?.taskId ?? "";
  const who: Vendor = desk ? (desk.checker ?? desk.worker) : (rest?.vendor ?? "anthropic");
  const doing = desk
    ? desk.checker
      ? desk.checker === desk.worker
        ? "checking its own work"
        : `checking ${vendorName[desk.worker]}'s work`
      : desk.phase === "waiting"
        ? "waiting for you"
        : "at work"
    : "finished";
  const stop = async () => {
    setStopping(true);
    setError(undefined);
    try {
      if (queue?.items.some((q) => q.id === taskId)) await api.queue.act(taskId, "cancel");
      else await api.cancelTask(taskId);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Crosswise couldn't stop it. Try again.");
      setStopping(false);
    }
  };
  const lamp = desk?.lamp;
  const stat = (label: string, value: string) => (
    <div className="flex flex-col gap-1">
      <dt>{label}</dt>
      <dd className="text-[13px] text-zinc-900 dark:text-zinc-100">{value}</dd>
    </div>
  );

  return (
    <>
      <button
        type="button"
        aria-label="Close"
        tabIndex={-1}
        onClick={onClose}
        className="fixed inset-0 z-20 bg-black/35 sm:hidden"
      />
      <aside
        aria-label={`${vendorName[who]}, ${doing}`}
        className="fixed inset-x-0 bottom-0 z-30 flex flex-col gap-3 rounded-t-2xl border-t border-zinc-200 bg-white p-4 pb-7 shadow-2xl sm:absolute sm:inset-x-auto sm:top-4 sm:right-4 sm:bottom-auto sm:w-80 sm:rounded-2xl sm:border sm:pb-4 dark:border-zinc-700 dark:bg-zinc-900"
      >
        <div className="flex items-center gap-2">
          <VendorDot vendor={who} />
          <span className="font-semibold">{vendorName[who]}</span>
          <span className="text-sm text-zinc-500 dark:text-zinc-400">{doing}</span>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="-mr-1 ml-auto flex size-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <svg
              aria-hidden
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        <h2 className="text-[15px] font-medium">{desk?.title ?? rest?.title}</h2>
        <p className="text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">
          {desk ? deskSummary(desk) : rest ? restSummary(rest, now) : ""}
        </p>
        <dl className="grid grid-cols-3 gap-2 text-xs text-zinc-500 dark:text-zinc-400">
          {stat(
            "Tests",
            lamp === "pass"
              ? "Passing"
              : lamp === "fail"
                ? "Failing"
                : lamp === "run"
                  ? "Running"
                  : "Not run",
          )}
          {stat(
            "Tokens",
            `${tokens(desk?.tokens ?? rest?.tokens ?? 0)}${desk?.tokenLimit ? ` of ${tokens(desk.tokenLimit)}` : ""}`,
          )}
          {desk
            ? stat("Time", `${Math.max(0, Math.round((now - desk.startedAt) / 60_000))} min`)
            : stat("Result", rest?.outcome === "ready" ? "To merge" : "Done")}
        </dl>
        {error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
        {confirm ? (
          <div className="flex flex-col gap-2 rounded-xl border border-red-200 p-3 dark:border-red-900">
            <p className="text-sm">Stop this task? What it did so far stays, and it won't go on.</p>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={stopping}
                onClick={stop}
                className="min-h-10 flex-1 rounded-lg bg-red-600 px-3 text-sm font-semibold text-white disabled:opacity-60"
              >
                {stopping ? "Stopping…" : "Stop task"}
              </button>
              <button
                type="button"
                onClick={() => setConfirm(false)}
                className="min-h-10 rounded-lg border border-zinc-300 px-3 text-sm dark:border-zinc-600"
              >
                Keep going
              </button>
            </div>
          </div>
        ) : (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => onOpen(taskId)}
              className="min-h-10 flex-1 rounded-lg bg-zinc-900 px-3 text-sm font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900"
            >
              Open task
            </button>
            {desk && canStop && (
              <button
                type="button"
                onClick={() => setConfirm(true)}
                className="min-h-10 rounded-lg border border-red-300 px-3 text-sm text-red-700 dark:border-red-900 dark:text-red-300"
              >
                Stop
              </button>
            )}
          </div>
        )}
      </aside>
    </>
  );
}

/** The same work as a numbered list: on a phone under the office, and when there's no 3D. */
function DeskList({
  desks,
  resting,
  now,
  onPick,
}: {
  desks: Desk[];
  resting: Rester[];
  now: number;
  onPick: (taskId: string) => void;
}) {
  if (desks.length + resting.length === 0) return null;
  const row = (
    n: number,
    id: string,
    title: string,
    tone: string,
    vendor: Vendor,
    status: string,
  ) => (
    <li key={id}>
      <button
        type="button"
        onClick={() => onPick(id)}
        className="flex min-h-13 w-full items-center gap-3 rounded-xl border border-zinc-200 px-3 py-2 text-left hover:bg-zinc-50 focus-visible:outline-2 focus-visible:outline-sky-500 dark:border-zinc-800 dark:hover:bg-zinc-900"
      >
        <span
          aria-hidden
          className="relative flex size-6 shrink-0 items-center justify-center rounded-full border border-zinc-300 text-xs font-bold dark:border-zinc-600"
        >
          {n}
          <span className={`absolute -right-0.5 -bottom-0.5 size-2 rounded-full ${tone}`} />
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-sm font-medium">{title}</span>
          <span className="flex items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400">
            <VendorDot vendor={vendor} />
            <span className="truncate">{status}</span>
          </span>
        </span>
      </button>
    </li>
  );
  return (
    <ul aria-label="Who's working on what" className="flex flex-col gap-2">
      {desks.map((d, i) =>
        row(i + 1, d.taskId, d.title, TONE[d.phase], d.checker ?? d.worker, deskStatus(d)),
      )}
      {resting.map((r, i) =>
        row(desks.length + i + 1, r.taskId, r.title, TONE.rest, r.vendor, restStatus(r, now)),
      )}
    </ul>
  );
}

function Legend() {
  const item = (dot: string, text: string) => (
    <li className="flex items-center gap-1.5">
      <span aria-hidden className={`size-2 rounded-full ${dot}`} />
      {text}
    </li>
  );
  return (
    <ul
      aria-label="What the colours mean"
      className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-500 dark:text-zinc-400"
    >
      {item("bg-claude", "Claude")}
      {item("bg-gpt", "GPT")}
      <li className="text-zinc-400 dark:text-zinc-500">Desk light shows tests:</li>
      {item("bg-green-400", "passing")}
      {item("bg-amber-400", "running")}
      {item("bg-red-400", "failing")}
    </ul>
  );
}
