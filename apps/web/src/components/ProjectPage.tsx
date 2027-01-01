import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { api, type Features, type ProcessView, previewOrigin } from "../api";
import { GitRefreshContext, useStore } from "../hooks";
import { navigate, type ProjectTab } from "../routes";
import { isActive } from "../store";
import type { ProjectChanges as Changes, ProjectInfo, Vendor } from "../types";
import { plural, within } from "../workspace";
import { Composer } from "./Composer";
import { PreviewView } from "./PreviewView";
import { ProjectSettings, ProjectTasks, QueueControls } from "./ProjectTasks";
import { TerminalView } from "./TerminalView";
import { Button, Chip, relativeTime, StatusBadge, taskTitle, VendorDot, vendorName } from "./ui";

const TAB_LABEL: Record<ProjectTab, string> = {
  tasks: "Tasks",
  chat: "Chat",
  changes: "Changes",
  terminal: "Terminal",
  preview: "Preview",
};

/** One project: its git state up top, its tasks, changes, commands and preview in tabs. */
export function ProjectPage({
  project,
  tab,
  task,
  features,
}: {
  project: ProjectInfo;
  tab: ProjectTab;
  task: string | undefined;
  features: Features | undefined;
}) {
  const { folder } = project;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const queueOn = Boolean(features?.queue);
  const tabs = (["tasks", "chat", "changes", "terminal", "preview"] as const).filter(
    (t) => (t !== "tasks" || queueOn) && (t !== "preview" || features?.preview),
  );
  const current = tabs.includes(tab) ? tab : (tabs[0] ?? "changes");
  const go = (next: ProjectTab, id?: string) =>
    navigate({ page: "project", folder, tab: next, ...(id ? { task: id } : {}) });
  const queueIds = useStore((s) => s.queue?.items);
  // Queue tasks run in folders of their own, so their commands count by task as well as folder.
  const show = useCallback(
    (p: ProcessView) =>
      within(p.cwd, folder) ||
      Boolean(p.taskId && queueIds?.some((i) => i.id === p.taskId && i.project === folder)),
    [folder, queueIds],
  );

  return (
    <div className="flex min-h-full">
      <div className="min-w-0 flex-1 space-y-5 px-4 py-6 md:px-8">
        <Header
          project={project}
          settingsOpen={settingsOpen}
          onSettings={() => setSettingsOpen(!settingsOpen)}
        />
        {settingsOpen && (
          <ProjectSettingsPanel
            project={project}
            models={features?.models}
            queueOn={queueOn}
            canRemove={Boolean(features?.addProjects) && project.source === "app"}
          />
        )}
        {project.missing ? (
          <p
            role="status"
            className="rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-200"
          >
            This folder isn't there now, as when a drive is unplugged. Its tasks wait until it's
            back.
          </p>
        ) : (
          <>
            <nav
              aria-label="Project"
              className="-mx-1 flex gap-1 overflow-x-auto border-b border-zinc-200 dark:border-zinc-800"
            >
              {tabs.map((t) => (
                <button
                  key={t}
                  type="button"
                  aria-current={t === current ? "page" : undefined}
                  onClick={() => go(t)}
                  className="-mb-px border-b-2 border-transparent px-3 py-2 text-sm font-medium whitespace-nowrap text-zinc-500 hover:text-zinc-900 aria-[current=page]:border-zinc-900 aria-[current=page]:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100 dark:aria-[current=page]:border-zinc-100 dark:aria-[current=page]:text-zinc-100"
                >
                  {TAB_LABEL[t]}
                </button>
              ))}
            </nav>
            {current === "tasks" ? (
              <ProjectTasks project={folder} taskId={task} onOpen={(id) => go("tasks", id)} />
            ) : current === "chat" ? (
              <ProjectChats folder={folder} models={features?.models} />
            ) : current === "changes" ? (
              <ProjectChanges folder={folder} />
            ) : current === "terminal" ? (
              <div className="h-[70vh]">
                <TerminalView
                  show={show}
                  onOpenTask={(id) =>
                    queueIds?.some((i) => i.id === id)
                      ? go("tasks", id)
                      : navigate({ page: "chats", id })
                  }
                />
              </div>
            ) : features?.preview ? (
              <PreviewView
                origin={previewOrigin(features.preview)}
                reserved={features.preview.reserved}
                show={show}
              />
            ) : null}
          </>
        )}
      </div>
      <Rail folder={folder} show={show} queueOn={queueOn} />
    </div>
  );
}

function Header({
  project,
  settingsOpen,
  onSettings,
}: {
  project: ProjectInfo;
  settingsOpen: boolean;
  onSettings: () => void;
}) {
  const git = useStore((s) => s.projectGit[project.folder]);
  const refresh = useContext(GitRefreshContext);
  const [pushing, setPushing] = useState(false);
  const [error, setError] = useState<string>();
  // Pushing makes sense with commits ahead of origin, or a branch origin doesn't have yet.
  const neverPushed = Boolean(git?.branch && git.unpushed === undefined && git.origin);
  const canPush = !project.missing && (neverPushed || (git?.unpushed ?? 0) > 0);
  const push = async () => {
    setPushing(true);
    setError(undefined);
    try {
      await api.projects.push(project.folder);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't push");
    } finally {
      setPushing(false);
      refresh();
    }
  };
  return (
    <header className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 className="text-xl font-semibold tracking-tight">{project.name}</h1>
        <div className="flex flex-wrap items-center gap-1.5">
          {git?.branch && <Chip>on {git.branch}</Chip>}
          {git && git.uncommitted > 0 && (
            <Chip tone="amber">{plural(git.uncommitted, "uncommitted file")}</Chip>
          )}
          {git?.unpushed !== undefined && (
            <Chip tone={git.unpushed > 0 ? "sky" : "green"}>
              {git.unpushed > 0 ? `${plural(git.unpushed, "commit")} not pushed` : "Pushed"}
            </Chip>
          )}
          {neverPushed && <Chip tone="sky">Not on origin yet</Chip>}
        </div>
        <div className="ml-auto flex items-center gap-2">
          {canPush && (
            <Button variant="primary" disabled={pushing} onClick={() => void push()}>
              {pushing ? "Pushing…" : "Push"}
            </Button>
          )}
          <Button aria-expanded={settingsOpen} onClick={onSettings}>
            Project settings
          </Button>
        </div>
      </div>
      <p
        className="truncate font-mono text-xs text-zinc-500 dark:text-zinc-400"
        title={project.folder}
      >
        {project.folder}
      </p>
      {error && (
        <p
          role="alert"
          className="rounded-lg bg-rose-500/10 px-3 py-2 text-sm text-rose-700 dark:text-rose-300"
        >
          {error}
        </p>
      )}
    </header>
  );
}

function ProjectSettingsPanel({
  project,
  models,
  queueOn,
  canRemove,
}: {
  project: ProjectInfo;
  models?: Vendor[] | undefined;
  queueOn: boolean;
  canRemove: boolean;
}) {
  const [armed, setArmed] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  const remove = async () => {
    setRemoving(true);
    setError(undefined);
    try {
      await api.projects.remove(project.folder);
      navigate({ page: "home" });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't remove the project");
      setRemoving(false);
      setArmed(false);
    }
  };
  return (
    <section
      aria-label="Project settings"
      className="space-y-5 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800"
    >
      {queueOn && !project.missing && <ProjectSettings project={project.folder} models={models} />}
      {canRemove ? (
        <div className="space-y-2">
          <h2 className="text-sm font-medium">Remove from Crosswise</h2>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            Agents stop working in it. The folder and its files stay as they are.
          </p>
          <Button
            variant="danger"
            disabled={removing}
            onClick={() => (armed ? void remove() : setArmed(true))}
          >
            {removing ? "Removing…" : armed ? `Remove ${project.name}?` : "Remove project"}
          </Button>
          {error && (
            <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">
              {error}
            </p>
          )}
        </div>
      ) : (
        project.source === "startup" && (
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            This folder is set in CROSSWISE_PROJECTS on the server, so it's removed there.
          </p>
        )
      )}
    </section>
  );
}

const STATUS_NAME: Record<string, string> = {
  M: "Changed",
  A: "Added",
  D: "Deleted",
  R: "Renamed",
  C: "Copied",
  U: "Conflict",
  "?": "New",
};

/** Git's two status letters, as one word: the staged letter, or the working tree's. */
const statusName = (status: string) => {
  const letter = status[0] !== " " && status[0] !== "?" ? status[0] : status[1];
  return STATUS_NAME[letter ?? ""] ?? "Changed";
};

/** What isn't committed in the project, and its commits origin doesn't have. */
function ProjectChanges({ folder }: { folder: string }) {
  const git = useStore((s) => s.projectGit[folder]);
  const [changes, setChanges] = useState<Changes>();
  const [error, setError] = useState<string>();
  // Read again whenever the counts move, so the list matches the chips above it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the counts are the trigger
  useEffect(() => {
    let live = true;
    api.projects
      .changes(folder)
      .then((next) => {
        if (!live) return;
        setChanges(next);
        setError(undefined);
      })
      .catch((e) => live && setError(e instanceof Error ? e.message : "Couldn't read the changes"));
    return () => {
      live = false;
    };
  }, [folder, git?.uncommitted, git?.unpushed, git?.branch]);

  if (error)
    return (
      <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">
        {error}
      </p>
    );
  if (!changes) return <p className="text-sm text-zinc-500 dark:text-zinc-400">Reading git…</p>;
  const commits = changes.commits ?? [];
  if (changes.files.length === 0 && commits.length === 0)
    return (
      <p className="py-8 text-center text-sm text-zinc-500 dark:text-zinc-400">
        {changes.commits ? "Everything is committed and pushed." : "Everything is committed."}
      </p>
    );
  return (
    <div className="space-y-6">
      {changes.files.length > 0 && (
        <section aria-label="Not committed" className="space-y-1">
          <h2 className="px-1 pb-1 text-sm font-medium text-zinc-500 dark:text-zinc-400">
            Not committed · {changes.files.length}
            {changes.more ? "+" : ""}
          </h2>
          <ul className="divide-y divide-zinc-200 overflow-hidden rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
            {changes.files.map((file) => (
              <li key={file.path} className="flex items-center gap-3 px-3 py-2 text-sm">
                <span className="w-16 shrink-0 text-xs text-zinc-500 dark:text-zinc-400">
                  {statusName(file.status)}
                </span>
                <code className="min-w-0 truncate font-mono text-[13px]" title={file.path}>
                  {file.path}
                </code>
              </li>
            ))}
          </ul>
          {changes.more && (
            <p className="px-1 text-xs text-zinc-500 dark:text-zinc-400">
              More files changed than shown here.
            </p>
          )}
        </section>
      )}
      {commits.length > 0 && (
        <section aria-label="Not pushed" className="space-y-1">
          <h2 className="px-1 pb-1 text-sm font-medium text-zinc-500 dark:text-zinc-400">
            Not pushed · {commits.length}
          </h2>
          <ul className="divide-y divide-zinc-200 overflow-hidden rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
            {commits.map((commit) => (
              <li key={commit.sha} className="flex items-center gap-3 px-3 py-2 text-sm">
                <code className="w-16 shrink-0 font-mono text-xs text-zinc-500 dark:text-zinc-400">
                  {commit.sha}
                </code>
                <span className="min-w-0 truncate">{commit.subject}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** Chats about this project, which can read its code, and the box to start one. */
function ProjectChats({ folder, models }: { folder: string; models?: Vendor[] | undefined }) {
  const tasks = useStore((s) => s.tasks);
  const chats = useMemo(() => tasks.filter((t) => t.project === folder), [tasks, folder]);
  return (
    <div className="space-y-6">
      <Composer
        project={folder}
        {...(models ? { models } : {})}
        onCreated={(task) => navigate({ page: "chats", id: task.id })}
      />
      {chats.length === 0 ? (
        <p className="py-6 text-center text-sm text-zinc-500 dark:text-zinc-400">
          Ask about this project and both models can read its code to answer.
        </p>
      ) : (
        <ul className="divide-y divide-zinc-200 overflow-hidden rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
          {chats.map((task) => (
            <li key={task.id}>
              <button
                type="button"
                onClick={() => navigate({ page: "chats", id: task.id })}
                className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-zinc-50 dark:hover:bg-zinc-900"
              >
                <span className="min-w-0 flex-1 truncate text-sm">{taskTitle(task)}</span>
                <StatusBadge status={task.status} />
                <span className="hidden w-20 shrink-0 text-right text-xs text-zinc-500 sm:block dark:text-zinc-400">
                  {relativeTime(task.updatedAt)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Beside the page on wide screens: who is working here, what's running, and the spend. */
function Rail({
  folder,
  show,
  queueOn,
}: {
  folder: string;
  show: (p: ProcessView) => boolean;
  queueOn: boolean;
}) {
  const agents = useStore((s) => s.agents);
  const items = useStore((s) => s.queue?.items);
  const processes = useStore((s) => s.processes);
  const here = useMemo(() => {
    const ids = new Set(items?.filter((i) => i.project === folder).map((i) => i.id));
    return Object.values(agents).filter((a) => isActive(a) && ids.has(a.taskId));
  }, [agents, items, folder]);
  const running = processes.filter((p) => p.status === "running" && show(p));
  const heading = "text-xs font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400";
  return (
    <aside
      aria-label="Activity"
      className="hidden w-72 shrink-0 space-y-6 border-l border-zinc-200 p-5 xl:block dark:border-zinc-800"
    >
      <section className="space-y-2">
        <h2 className={heading}>Live agents</h2>
        {here.length === 0 ? (
          <p className="text-sm text-zinc-500 dark:text-zinc-400">None working here now.</p>
        ) : (
          <ul className="space-y-1.5">
            {here.map((agent) => (
              <li key={agent.agentId} className="flex items-center gap-2 text-sm">
                <VendorDot vendor={agent.vendor} />
                <span className="font-medium">{vendorName[agent.vendor]}</span>
                <span className="min-w-0 truncate text-zinc-500 dark:text-zinc-400">
                  {agent.label}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="space-y-2">
        <h2 className={heading}>Running</h2>
        {running.length === 0 ? (
          <p className="text-sm text-zinc-500 dark:text-zinc-400">No commands running.</p>
        ) : (
          <ul className="space-y-1.5">
            {running.map((p) => (
              <li key={p.id} className="flex items-center gap-2">
                <span
                  aria-hidden
                  className="size-2 shrink-0 animate-pulse rounded-full bg-emerald-500"
                />
                <code className="min-w-0 truncate font-mono text-xs">{p.command}</code>
              </li>
            ))}
          </ul>
        )}
      </section>
      {queueOn && (
        <section className="space-y-2">
          <h2 className={heading}>Queue</h2>
          <QueueControls />
        </section>
      )}
    </aside>
  );
}

export default ProjectPage;
