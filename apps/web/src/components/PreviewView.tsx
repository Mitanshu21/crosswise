import { useEffect, useState } from "react";
import { api, type ProcessView } from "../api";
import { useStore } from "../hooks";
import { Button } from "./ui";

/** The preview's own address, another origin than the app's, with a pass when one is needed. */
const previewUrl = (origin: string, ticket?: string) =>
  `${origin}/${ticket ? `?crosswise_ticket=${encodeURIComponent(ticket)}` : ""}`;

/** The dev servers agents started, shown live in a frame, at full width or a phone's. */
export function PreviewView({
  origin,
  reserved = [],
  show,
}: {
  /** The preview's origin, from `previewOrigin`. */
  origin: string;
  reserved?: readonly number[];
  /** Keeps only some commands' servers, such as those of one project. */
  show?: (process: ProcessView) => boolean;
}) {
  const all = useStore((s) => s.processes);
  const processes = show ? all.filter(show) : all;
  const servers = processes.flatMap((p) =>
    p.ports.filter((port) => !reserved.includes(port)).map((port) => ({ port, process: p })),
  );
  const [picked, setPicked] = useState<number>();
  const [src, setSrc] = useState<string>();
  const [phone, setPhone] = useState(false);
  const [loads, setLoads] = useState(0);
  const [error, setError] = useState<string>();
  const port = servers.some((s) => s.port === picked) ? picked : servers[0]?.port;

  // Shows the picked server, with a fresh pass each time it changes or reloads.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a reload asks for a fresh pass
  useEffect(() => {
    if (port === undefined) return setSrc(undefined);
    let live = true;
    setError(undefined);
    api
      .previewPort(port)
      .then(({ ticket }) => live && setSrc(previewUrl(origin, ticket)))
      .catch((e) => live && setError(e instanceof Error ? e.message : "Couldn't open the preview"));
    return () => {
      live = false;
    };
  }, [port, origin, loads]);

  async function openTab() {
    if (port === undefined) return;
    // Opened at once, so a popup blocker allows it, then pointed at a fresh pass.
    const tab = window.open("about:blank", "_blank");
    if (!tab) return setError("The browser blocked the new tab. Allow pop-ups for this page.");
    try {
      const { ticket } = await api.previewPort(port);
      tab.opener = null;
      tab.location.href = previewUrl(origin, ticket);
    } catch (e) {
      tab.close();
      setError(e instanceof Error ? e.message : "Couldn't open the preview");
    }
  }

  if (port === undefined) {
    return (
      <div className="mx-auto mt-24 max-w-md text-center">
        <h1 className="text-lg font-semibold tracking-tight">No dev server running</h1>
        <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
          When an agent starts one, such as with npm run dev, it shows here as it updates.
        </p>
      </div>
    );
  }

  return (
    <div className="mx-auto flex h-full max-w-6xl flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {servers.length > 1 ? (
          <select
            aria-label="Dev server"
            value={port}
            onChange={(e) => setPicked(Number(e.target.value))}
            className="rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
          >
            {servers.map(({ port: p, process }) => (
              <option key={`${process.id}:${p}`} value={p}>
                localhost:{p} · {process.command}
              </option>
            ))}
          </select>
        ) : (
          <code className="truncate font-mono text-sm">
            localhost:{port} · {servers[0]?.process.command}
          </code>
        )}
        <span className="ml-auto flex gap-1">
          <button
            type="button"
            aria-pressed={phone}
            onClick={() => setPhone(!phone)}
            className="rounded-lg px-2.5 py-1.5 text-sm font-medium text-zinc-600 hover:bg-zinc-100 aria-pressed:bg-zinc-900 aria-pressed:text-white dark:text-zinc-300 dark:hover:bg-zinc-800 dark:aria-pressed:bg-white dark:aria-pressed:text-zinc-900"
          >
            Phone size
          </button>
          <Button variant="secondary" className="h-8" onClick={() => setLoads(loads + 1)}>
            Reload
          </Button>
          <Button variant="secondary" className="h-8" onClick={() => void openTab()}>
            Open in a tab
          </Button>
        </span>
      </div>
      {error && (
        <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
          {error}
        </p>
      )}
      <div className="flex min-h-[60vh] flex-1 justify-center overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800">
        {src && (
          <iframe
            // A new frame for each server and reload, as the address alone may not change.
            key={`${port}:${loads}`}
            title="Preview"
            src={src}
            // Its own origin already keeps it from the app; these keep it from the app's tab.
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
            referrerPolicy="no-referrer"
            className={`h-full ${phone ? "w-[390px] border-x border-zinc-200 dark:border-zinc-800" : "w-full"}`}
          />
        )}
      </div>
    </div>
  );
}
