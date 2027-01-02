import {
  Component,
  type FormEvent,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import { api, type Features, onTailnetAddress, RESTARTED, saveToken } from "./api";
import { AddProject } from "./components/AddProject";
import { ChatsPage } from "./components/ChatsPage";
import { Home, NeedsYouPage } from "./components/Home";
import { Sidebar } from "./components/Sidebar";
import { TailnetHint } from "./components/TailnetHint";
import { Button } from "./components/ui";
import { GitRefreshContext, ReconnectContext, useDispatch, useStore } from "./hooks";
import { navigate, openChat, routeHash, useRoute } from "./routes";
import type { TaskView } from "./types";

const failed = (what: string) => () => (
  <p role="alert" className="p-6 text-sm text-rose-700 dark:text-rose-300">
    Couldn't load {what}. Reload the page to try again.
  </p>
);
// Loaded when first opened, so the first page stays small.
const ProjectPage = lazy(() =>
  import("./components/ProjectPage").then(
    (m) => ({ default: m.ProjectPage }),
    () => ({ default: failed("the project") }),
  ),
);
const PhonePage = lazy(() =>
  import("./components/PhonePage").then(
    (m) => ({ default: m.PhonePage }),
    () => ({ default: failed("the phone guide") }),
  ),
);
const LiveView = lazy(() =>
  import("./components/LiveView").then(
    (m) => ({ default: m.LiveView }),
    () => ({ default: failed("the office") }),
  ),
);
const SettingsPage = lazy(() =>
  import("./components/SettingsPage").then(
    (m) => ({ default: m.SettingsPage }),
    () => ({ default: failed("settings") }),
  ),
);

/** How often each project's git status is read while the page is in view. */
const GIT_EVERY_MS = 10_000;
/** How often the app, while in front, tells Crosswise so; it counts as away after 45 seconds. */
const PRESENT_EVERY_MS = 30_000;
/** How long the server may be out of reach before the page says so, so a normal start doesn't flash it. */
export const OFFLINE_AFTER_MS = 4000;

export function App() {
  const route = useRoute();
  const connected = useStore((s) => s.connected);
  const authRequired = useStore((s) => s.authRequired);
  const forbidden = useStore((s) => s.forbidden);
  const waiting = useStore((s) => s.approvals.length);
  const projects = useStore((s) => s.projects);
  const queue = useStore((s) => s.queue);
  const tasks = useStore((s) => s.tasks);
  const dispatch = useDispatch();
  const [features, setFeatures] = useState<Features>();
  const [adding, setAdding] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [settingsOpened, setSettingsOpened] = useState(false);
  const [gitRead, setGitRead] = useState(0);
  const refreshGit = useCallback(() => setGitRead((n) => n + 1), []);
  const closeAdd = useCallback(() => setAdding(false), []);
  const closeDrawer = useCallback(() => setDrawer(false), []);
  const [unreachable, setUnreachable] = useState(false);
  useEffect(() => {
    setUnreachable(false);
    if (connected) return;
    const timer = setTimeout(() => setUnreachable(true), OFFLINE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [connected]);

  // What this server can do, read again on each reconnect since its settings may have changed.
  // Adding or removing a project changes the folders commands may run in, so that too.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `projects` is the trigger
  useEffect(() => {
    if (!connected) return;
    let live = true;
    const read = () =>
      api
        .health()
        .then((health) => {
          if (live) setFeatures(health.features);
        })
        .catch(() => {});
    void read();
    // A restart from Settings can change the AIs, even before the stream notices it dropped.
    window.addEventListener(RESTARTED, read);
    return () => {
      live = false;
      window.removeEventListener(RESTARTED, read);
    };
  }, [connected, projects]);

  // Git changes outside Crosswise too, so it's read now and then, and when a queued task moves.
  const version = `${gitRead}|${projects.map((p) => p.folder).join()}|${queue?.items.map((i) => `${i.id}:${i.status}`).join() ?? ""}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the trigger
  useEffect(() => {
    if (!connected || projects.length === 0) return;
    let live = true;
    const read = () => {
      if (document.visibilityState !== "visible") return;
      api.projects
        .git()
        .then((git) => live && dispatch({ type: "project-git", git }))
        .catch(() => {});
    };
    read();
    const timer = setInterval(read, GIT_EVERY_MS);
    document.addEventListener("visibilitychange", read);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [version, connected]);

  useEffect(() => {
    document.title = waiting > 0 ? `(${waiting}) Crosswise` : "Crosswise";
  }, [waiting]);

  // While the app is in front, it says so, with the task it shows: a finished task's
  // notification then waits a little, and isn't sent once the task has been opened.
  const looking =
    route.page === "project"
      ? (route.task ?? route.answer)
      : route.page === "chats"
        ? route.id
        : undefined;
  useEffect(() => {
    if (!connected || !features?.push) return;
    const say = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) {
        api.push.present(looking).catch(() => {});
      }
    };
    say();
    const timer = setInterval(say, PRESENT_EVERY_MS);
    window.addEventListener("focus", say);
    document.addEventListener("visibilitychange", say);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", say);
      document.removeEventListener("visibilitychange", say);
    };
  }, [connected, features?.push, looking]);

  useEffect(() => {
    if (route.page === "settings") setSettingsOpened(true);
  }, [route.page]);

  const onCreated = (created: TaskView) => {
    // Show it at once rather than waiting for the stream to announce it.
    dispatch({ type: "task", task: created });
    openChat(created);
  };
  const openTask = (id: string) => {
    // The live view also shows queued coding tasks, which live on their project's page.
    const item = queue?.items.find((i) => i.id === id);
    if (item) navigate({ page: "project", folder: item.project, tab: "tasks", task: item.id });
    else openChat(tasks.find((t) => t.id === id) ?? { id });
  };
  const canAdd = Boolean(features?.addProjects);
  const sidebar = (onNavigate?: () => void) => (
    <Sidebar
      route={route}
      canAddProjects={canAdd}
      onAddProject={() => {
        onNavigate?.();
        setAdding(true);
      }}
      {...(onNavigate ? { onNavigate } : {})}
    />
  );

  const blocked = forbidden || authRequired;
  let page: ReactNode = null;
  if (forbidden) {
    page = (
      <p role="alert" className="mx-auto mt-24 max-w-md px-4 text-center text-sm">
        The Crosswise server refused this address. Open it on localhost, or add this host name to
        CROSSWISE_ALLOWED_HOSTS on the server.
      </p>
    );
  } else if (authRequired) {
    page = <TokenPrompt />;
  } else if (route.page === "needs") {
    page = <NeedsYouPage />;
  } else if (route.page === "live") {
    page = (
      <div className="h-full px-4 py-4 md:px-8">
        <LiveView onOpenTask={openTask} models={features?.models} />
      </div>
    );
  } else if (route.page === "chats") {
    page = <ChatsPage id={route.id} features={features} onCreated={onCreated} />;
  } else if (route.page === "project") {
    const project = projects.find((p) => p.folder === route.folder);
    page = project ? (
      <ProjectPage
        key={project.folder}
        project={project}
        tab={route.tab}
        task={route.task}
        answer={route.answer}
        features={features}
      />
    ) : (
      <p className="mx-auto mt-24 max-w-md px-4 text-center text-sm text-zinc-500 dark:text-zinc-400">
        {connected ? "That project isn't in Crosswise." : "Connecting…"}
      </p>
    );
  } else if (route.page === "phone") {
    page = <PhonePage />;
  } else if (route.page === "home") {
    page = (
      <Home
        canAddProjects={canAdd}
        onAddProject={() => setAdding(true)}
        onCreated={onCreated}
        phoneSetUp={Boolean(features?.tailnet)}
        models={features?.models}
        push={features?.push}
      />
    );
  }

  return (
    <GitRefreshContext.Provider value={refreshGit}>
      <div className="grid h-dvh grid-cols-1 md:grid-cols-[248px_1fr] pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]">
        <aside className="hidden min-h-0 border-r border-zinc-200 md:block dark:border-zinc-800">
          {sidebar()}
        </aside>
        <main className="flex min-h-0 min-w-0 flex-col">
          <header className="flex items-center gap-3 border-b border-zinc-200 px-3 py-2 md:hidden dark:border-zinc-800">
            <button
              type="button"
              aria-label="Menu"
              aria-expanded={drawer}
              onClick={() => setDrawer(true)}
              className="rounded-lg p-2 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <svg aria-hidden viewBox="0 0 20 20" className="size-5" fill="currentColor">
                <path d="M3 5h14v1.5H3zm0 4.25h14v1.5H3zm0 4.25h14V15H3z" />
              </svg>
            </button>
            <span className="font-semibold tracking-tight">Crosswise</span>
            <span
              role="status"
              className={`ml-auto size-2 rounded-full ${connected ? "bg-emerald-500" : "animate-pulse bg-zinc-400"}`}
            >
              <span className="sr-only">{connected ? "Connected" : "Reconnecting"}</span>
            </span>
          </header>
          {unreachable && !blocked && (
            <p
              role="status"
              className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
            >
              Can't reach Crosswise on your computer. Check that it's running and Tailscale is on.
              Trying again…
            </p>
          )}
          {features?.tailnet && !blocked && (
            <TailnetHint url={features.tailnet.url} ip={features.tailnet.ip} />
          )}
          <div className="min-h-0 flex-1 overflow-y-auto">
            <Suspense
              fallback={<p className="p-6 text-sm text-zinc-500 dark:text-zinc-400">Opening…</p>}
            >
              <PageBoundary at={routeHash(route)}>{page}</PageBoundary>
              {/* Stays mounted once opened, so leaving the page keeps unsaved notes. */}
              {settingsOpened && !blocked && (
                <div hidden={route.page !== "settings"}>
                  <SettingsPage features={features} active={route.page === "settings"} />
                </div>
              )}
            </Suspense>
          </div>
        </main>
      </div>
      {drawer && <Drawer onClose={closeDrawer}>{sidebar(closeDrawer)}</Drawer>}
      {adding && canAdd && <AddProject onClose={closeAdd} />}
    </GitRefreshContext.Provider>
  );
}

/** Keeps a page that fails to draw from taking the whole app down; moving on tries again. */
class PageBoundary extends Component<{ at: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidUpdate(before: { at: string }) {
    if (this.state.failed && before.at !== this.props.at) this.setState({ failed: false });
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <p role="alert" className="mx-auto mt-24 max-w-md px-4 text-center text-sm">
        This page hit a problem. Go to another page, or reload to try again.
      </p>
    );
  }
}

/** The sidebar on a phone, over the page; tapping outside or pressing Esc closes it. */
function Drawer({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-40 md:hidden">
      <button
        type="button"
        aria-label="Close menu"
        className="absolute inset-0 bg-black/40"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Menu"
        className="relative h-full w-72 max-w-[85vw] bg-zinc-50 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] shadow-xl dark:bg-zinc-950"
      >
        {children}
      </div>
    </div>
  );
}

function TokenPrompt() {
  const reconnect = useContext(ReconnectContext);
  const failures = useStore((s) => s.authFailures);
  const [value, setValue] = useState("");
  const [triedAt, setTriedAt] = useState<number>();
  const checking = triedAt !== undefined && failures === triedAt;
  const wrong = triedAt !== undefined && failures > triedAt;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!value.trim() || checking) return;
    saveToken(value);
    setTriedAt(failures);
    reconnect();
  };
  return (
    <form onSubmit={submit} className="mx-auto mt-24 max-w-sm space-y-3 px-4">
      <h1 className="text-lg font-semibold">Enter your access token</h1>
      <p className="text-sm text-zinc-500 dark:text-zinc-400">
        This Crosswise server needs the token set in CROSSWISE_TOKEN.{" "}
        {onTailnetAddress()
          ? "On this fallback link it is kept until you close the tab. Use the link only with Tailscale on."
          : "It is saved in this browser only."}
      </p>
      <label htmlFor="token" className="sr-only">
        Access token
      </label>
      <input
        id="token"
        type="password"
        autoComplete="current-password"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
      />
      <Button type="submit" variant="primary" disabled={!value.trim() || checking}>
        {checking ? "Checking…" : "Connect"}
      </Button>
      {wrong && (
        <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
          That token didn't work. Check CROSSWISE_TOKEN on the server.
        </p>
      )}
    </form>
  );
}
