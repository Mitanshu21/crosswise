import { useEffect, useState } from "react";
import { Button } from "./ui";

const PROBE_MS = 10_000;

/** True when this browser can open the name link; the answer itself can't be read. */
async function opens(url: string): Promise<boolean> {
  try {
    await fetch(new URL("api/health", url), {
      mode: "no-cors",
      cache: "no-store",
      signal: AbortSignal.timeout(PROBE_MS),
    });
    return true;
  } catch {
    return false;
  }
}

/** On the fallback address, says how to get the normal link working when this device can't open it. */
export function TailnetHint({
  url,
  ip,
  hostname = location.hostname,
}: {
  /** The normal link, by this server's Tailscale name. */
  url: string;
  /** The server's Tailscale address, when it also answers there. */
  ip?: string | undefined;
  hostname?: string;
}) {
  const [state, setState] = useState<"checking" | "opens" | "blocked" | "hidden">("checking");
  const [tries, setTries] = useState(0);
  const byAddress = ip !== undefined && hostname === ip;

  // biome-ignore lint/correctness/useExhaustiveDependencies: another try checks again
  useEffect(() => {
    if (!byAddress) return;
    let live = true;
    void opens(url).then((ok) => live && setState(ok ? "opens" : "blocked"));
    return () => {
      live = false;
    };
  }, [byAddress, url, tries]);

  if (!byAddress || state === "hidden" || (state === "checking" && tries === 0)) return null;
  const link = (
    <a href={url} className="font-medium break-all underline underline-offset-2">
      {url}
    </a>
  );
  return (
    <section
      aria-label="Tailscale link"
      className="border-b border-amber-300/70 bg-amber-50 px-4 py-3 text-sm dark:border-amber-800/60 dark:bg-amber-950/30"
    >
      {state === "opens" ? (
        <p>The normal link works on this device. Use it instead: {link}</p>
      ) : (
        <>
          <p>
            This device reached Crosswise by its address, but can't open the normal link, {link}.
            Usually it can't look up the name. On Android, try these in order:
          </p>
          <ol className="mt-1 list-decimal pl-5">
            <li>Settings, Private DNS: Off or Automatic.</li>
            <li>Chrome, Privacy and security, Use secure DNS: off.</li>
            <li>Tailscale app, Use Tailscale DNS: on. Then turn Tailscale off and on.</li>
          </ol>
          <p className="mt-1">
            If no device can open it, tailscale serve isn't running on the computer.
          </p>
        </>
      )}
      <div className="mt-2 flex gap-2">
        {state !== "opens" && (
          <Button
            className="h-8"
            disabled={state === "checking"}
            onClick={() => {
              setState("checking");
              setTries(tries + 1);
            }}
          >
            {state === "checking" ? "Checking…" : "Check again"}
          </Button>
        )}
        <Button className="h-8" onClick={() => setState("hidden")}>
          Hide
        </Button>
      </div>
    </section>
  );
}
