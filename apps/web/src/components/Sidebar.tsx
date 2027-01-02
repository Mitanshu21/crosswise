import { type ReactNode, useMemo } from "react";
import { useStore } from "../hooks";
import { navigate, type Route } from "../routes";
import { isActive } from "../store";
import {
  heldBySpend,
  inbox,
  type ProjectState,
  projectCounts,
  projectDot,
  projectState,
} from "../workspace";

const DOT_LABEL: Record<ProjectState, string> = {
  needs: "needs you",
  working: "working",
  idle: "",
  missing: "folder not there",
};

/** The way around: Home, what needs you, live agents, chats, every project, and settings. */
export function Sidebar({
  route,
  canAddProjects,
  onAddProject,
  onNavigate,
}: {
  route: Route;
  canAddProjects: boolean;
  onAddProject: () => void;
  /** Called after each move, so the phone's drawer can close. */
  onNavigate?: () => void;
}) {
  const connected = useStore((s) => s.connected);
  const approvals = useStore((s) => s.approvals);
  const queue = useStore((s) => s.queue);
  const tasks = useStore((s) => s.tasks);
  const agents = useStore((s) => s.agents);
  const projects = useStore((s) => s.projects);
  const needs = useMemo(
    () => inbox({ approvals, queue, tasks }).length + (heldBySpend(queue) > 0 ? 1 : 0),
    [approvals, queue, tasks],
  );
  const live = useMemo(() => Object.values(agents).filter(isActive).length, [agents]);
  const go = (to: Route) => {
    navigate(to);
    onNavigate?.();
  };
  const item = (to: Route, label: string, count?: number, tone?: "amber") => {
    const current =
      route.page === to.page &&
      (to.page !== "project" || (route.page === "project" && route.folder === to.folder));
    return (
      <NavButton current={current} onClick={() => go(to)}>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {count !== undefined && count > 0 && (
          <span
            className={`rounded-full px-1.5 text-xs font-medium tabular-nums ${tone === "amber" ? "bg-amber-400/20 text-amber-800 dark:text-amber-300" : "text-zinc-500 dark:text-zinc-400"}`}
          >
            {count}
          </span>
        )}
      </NavButton>
    );
  };

  return (
    <div className="flex h-full flex-col gap-5 p-3">
      <div className="flex items-center gap-2 px-2 pt-1">
        <span className="text-base font-semibold tracking-tight">Crosswise</span>
      </div>
      <nav aria-label="Main" className="space-y-0.5">
        {item({ page: "home" }, "Home")}
        {item({ page: "needs" }, "Needs you", needs, "amber")}
        {item({ page: "live" }, "Live agents", live)}
        {item({ page: "chats" }, "Chats")}
      </nav>
      {(projects.length > 0 || canAddProjects) && (
        <nav aria-label="Projects" className="min-h-0 space-y-0.5 overflow-y-auto">
          <h2 className="px-2 pb-1 text-xs font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">
            Projects
          </h2>
          {projects.map((project) => {
            const state = projectState(
              projectCounts(queue?.items ?? [], project.folder),
              project.missing,
            );
            const current = route.page === "project" && route.folder === project.folder;
            return (
              <NavButton
                key={project.folder}
                current={current}
                title={project.folder}
                onClick={() => go({ page: "project", folder: project.folder, tab: "tasks" })}
              >
                <span aria-hidden className={`size-2 shrink-0 rounded-full ${projectDot[state]}`} />
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                {DOT_LABEL[state] && <span className="sr-only">, {DOT_LABEL[state]}</span>}
              </NavButton>
            );
          })}
          {canAddProjects && (
            <NavButton current={false} onClick={onAddProject}>
              <span aria-hidden className="w-2 text-center leading-none">
                +
              </span>
              <span className="text-zinc-500 dark:text-zinc-400">Add project</span>
            </NavButton>
          )}
        </nav>
      )}
      <div className="mt-auto space-y-0.5">
        {item({ page: "phone" }, "Use on your phone")}
        {item({ page: "settings" }, "Settings")}
        <p
          role="status"
          className="flex items-center gap-2 px-2 pt-2 text-xs text-zinc-500 dark:text-zinc-400"
        >
          <span
            aria-hidden
            className={`size-2 rounded-full ${connected ? "bg-emerald-500" : "animate-pulse bg-zinc-400"}`}
          />
          {connected ? "Connected" : "Reconnecting…"}
        </p>
      </div>
    </div>
  );
}

function NavButton({
  current,
  children,
  ...props
}: {
  current: boolean;
  children: ReactNode;
  onClick: () => void;
  title?: string;
}) {
  return (
    <button
      type="button"
      aria-current={current ? "page" : undefined}
      {...props}
      className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-sky-500 aria-[current=page]:bg-zinc-200/70 aria-[current=page]:font-medium aria-[current=page]:text-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-900 dark:aria-[current=page]:bg-zinc-800 dark:aria-[current=page]:text-zinc-100"
    >
      {children}
    </button>
  );
}
