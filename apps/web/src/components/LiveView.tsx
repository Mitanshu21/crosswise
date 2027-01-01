import {
  Component,
  lazy,
  type ReactNode,
  Suspense,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useStore } from "../hooks";
import { layout } from "../scene/layout";
import { type AgentLive, isActive } from "../store";
import { taskTitle, VendorDot, vendorName } from "./ui";

const AgentScene = lazy(() => import("../scene/AgentScene"));

/** At most this many agents carry a floating label; the rest show theirs on hover. */
const MAX_LABELS = 16;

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

/** Every running agent in 3D, with what each is doing, grouped by task. */
export function LiveView({ onOpenTask }: { onOpenTask: (taskId: string) => void }) {
  const agents = useStore((s) => s.agents);
  const tasks = useStore((s) => s.tasks);
  const queued = useStore((s) => s.queue?.items);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const dark = useMediaQuery("(prefers-color-scheme: dark)");
  const webgl = useMemo(supportsWebGL, []);
  const [hovered, setHovered] = useState<string>();
  const labels = useRef(new Map<string, HTMLElement>());

  const active = useMemo(() => Object.values(agents).filter(isActive), [agents]);
  const titles = useMemo(
    () =>
      new Map([
        ...tasks.map((t): [string, string] => [t.id, taskTitle(t)]),
        ...(queued ?? []).map((q): [string, string] => [q.id, `Queue: ${q.ask.split("\n")[0]}`]),
      ]),
    [tasks, queued],
  );
  const placed = useMemo(() => {
    const order = new Map(tasks.map((t) => [t.id, t.createdAt]));
    return layout(active, order);
  }, [active, tasks]);
  // Labels go to the oldest tasks first, so they don't jump between agents as events arrive.
  const labelled = useMemo(() => {
    const first = placed.placements.slice(0, MAX_LABELS).map((p) => p.agent);
    const extra = active.find((a) => a.agentId === hovered);
    return extra && !first.includes(extra) ? [...first, extra] : first;
  }, [placed, active, hovered]);
  const labelKey = labelled.map((a) => a.agentId).join(" ");
  const groups = useMemo(() => groupByTask(active, titles), [active, titles]);

  const list = <AgentList groups={groups} onOpenTask={onOpenTask} />;
  const notice = (text: string) => (
    <div className="flex h-full items-center justify-center p-6 text-center text-sm text-zinc-500 dark:text-zinc-400">
      {text}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 lg:flex-row">
      <section
        aria-label="3D view of running agents"
        className={`relative min-h-[320px] flex-1 ${hovered ? "cursor-pointer" : ""} overflow-hidden rounded-2xl border border-zinc-200 bg-gradient-to-b from-zinc-50 to-white dark:border-zinc-800 dark:from-zinc-900 dark:to-zinc-950`}
      >
        {webgl ? (
          <SceneBoundary
            fallback={notice("The 3D view couldn't load. The list shows the same agents.")}
          >
            <Suspense fallback={<div className="h-full animate-pulse" />}>
              <AgentScene
                layout={placed}
                labels={labels}
                labelKey={labelKey}
                reducedMotion={reducedMotion}
                dark={dark}
                onHover={setHovered}
                onPick={onOpenTask}
              />
            </Suspense>
            <div aria-hidden className="pointer-events-none absolute inset-0">
              {labelled.map((agent) => (
                <div
                  key={agent.agentId}
                  ref={(el) => {
                    if (el) labels.current.set(agent.agentId, el);
                    else labels.current.delete(agent.agentId);
                  }}
                  style={{ opacity: 0 }}
                  className="absolute top-0 left-0 max-w-48 rounded-lg bg-white/85 px-2 py-1 text-xs shadow-sm ring-1 ring-zinc-900/5 backdrop-blur will-change-transform dark:bg-zinc-900/85 dark:ring-white/10"
                >
                  <div className="flex items-center gap-1.5 font-medium">
                    <VendorDot vendor={agent.vendor} />
                    {vendorName[agent.vendor]} · {agent.role}
                  </div>
                  <div className="truncate text-zinc-500 dark:text-zinc-400">{agent.label}</div>
                </div>
              ))}
            </div>
          </SceneBoundary>
        ) : (
          notice(
            "The 3D view needs WebGL, which this browser can't provide. The list shows the same agents.",
          )
        )}
        {webgl && active.length === 0 && (
          <p className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 px-6 text-center text-sm text-zinc-500 dark:text-zinc-400">
            No agents are running. Start a task and they'll appear here as they work.
          </p>
        )}
        <Legend />
      </section>
      <aside className="max-h-[40vh] overflow-y-auto lg:max-h-none lg:w-80">{list}</aside>
    </div>
  );
}

interface Group {
  taskId: string;
  ask: string;
  agents: AgentLive[];
}

function groupByTask(active: readonly AgentLive[], titles: ReadonlyMap<string, string>): Group[] {
  const groups = new Map<string, Group>();
  for (const agent of active) {
    let group = groups.get(agent.taskId);
    if (!group) {
      group = { taskId: agent.taskId, ask: titles.get(agent.taskId) ?? "Task", agents: [] };
      groups.set(agent.taskId, group);
    }
    group.agents.push(agent);
  }
  for (const group of groups.values()) {
    group.agents.sort((a, b) => Number(a.role === "reviewer") - Number(b.role === "reviewer"));
  }
  return [...groups.values()];
}

function AgentList({
  groups,
  onOpenTask,
}: {
  groups: Group[];
  onOpenTask: (taskId: string) => void;
}) {
  const count = groups.reduce((n, g) => n + g.agents.length, 0);
  return (
    <div className="space-y-3">
      <h2 className="text-sm font-semibold">
        {count} agent{count === 1 ? "" : "s"} on {groups.length} task
        {groups.length === 1 ? "" : "s"}
      </h2>
      <ul className="space-y-2">
        {groups.map((group) => (
          <li key={group.taskId}>
            <button
              type="button"
              onClick={() => onOpenTask(group.taskId)}
              className="w-full rounded-xl border border-zinc-200 p-3 text-left transition-colors hover:bg-zinc-50 focus-visible:outline-2 focus-visible:outline-sky-500 dark:border-zinc-800 dark:hover:bg-zinc-900"
            >
              <span className="line-clamp-2 text-sm font-medium">{group.ask}</span>
              <ul className="mt-2 space-y-1">
                {group.agents.map((agent) => (
                  <li key={agent.agentId} className="flex items-center gap-2 text-xs">
                    <VendorDot vendor={agent.vendor} />
                    <span className="font-medium">{vendorName[agent.vendor]}</span>
                    <span className="text-zinc-500 dark:text-zinc-400">{agent.role}</span>
                    <span className="ml-auto min-w-0 truncate text-zinc-500 dark:text-zinc-400">
                      {agent.label}
                    </span>
                  </li>
                ))}
              </ul>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Legend() {
  return (
    <ul className="pointer-events-none absolute bottom-3 left-3 flex flex-wrap gap-x-3 gap-y-1 rounded-lg bg-white/70 px-2.5 py-1.5 text-xs text-zinc-600 backdrop-blur dark:bg-zinc-900/70 dark:text-zinc-300">
      <li className="flex items-center gap-1.5">
        <span className="size-2 rounded-full bg-claude" />
        Claude
      </li>
      <li className="flex items-center gap-1.5">
        <span className="size-2 rounded-full bg-gpt" />
        GPT
      </li>
      <li className="flex items-center gap-1.5">
        <span className="size-2 rounded-full ring-2 ring-zinc-500 dark:ring-zinc-300" />
        Using a tool
      </li>
      <li className="flex items-center gap-1.5">
        <span className="size-2 rounded-full ring-2 ring-amber-400" />
        Waiting for you
      </li>
    </ul>
  );
}
