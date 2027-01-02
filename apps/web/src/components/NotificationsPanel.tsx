import { useCallback, useEffect, useState } from "react";
import { api, type PushDevice, type PushKinds } from "../api";
import { ALL_KINDS, type PushState, pushState, turnOff, turnOn } from "../notify";
import { Button, relativeTime } from "./ui";

const KINDS: Array<[keyof PushKinds, string, string]> = [
  ["needsYou", "Needs you", "A command waits for your OK, or a task waits on you"],
  ["ready", "Ready", "An answer is ready, or a change is ready to merge"],
  ["stopped", "Stopped", "A task stopped, or an answer couldn't be finished"],
];

const muted = "text-sm text-zinc-500 dark:text-zinc-400";

/** Why this device can't get notifications, and what the person can do about it. */
const WHY: Partial<Record<PushState["kind"], string>> = {
  insecure:
    "Notifications need the https link. Open Crosswise through your Tailscale link, the one ending in .ts.net, or on this computer at 127.0.0.1.",
  install:
    "On iPhone and iPad, add Crosswise to your Home Screen first: tap Share, then Add to Home Screen, and open it from there.",
  blocked:
    "Notifications are blocked for Crosswise in this browser. Allow them in the site's settings, behind the icon beside the address, then come back here.",
  unsupported: "This browser can't show notifications from Crosswise.",
};

/** Turns notifications on for this device, picks what it hears about, and lists the others. */
export function NotificationsPanel({ active = true }: { active?: boolean }) {
  const [key, setKey] = useState<string>();
  const [devices, setDevices] = useState<PushDevice[]>([]);
  const [state, setState] = useState<PushState>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [tested, setTested] = useState(false);

  const load = useCallback(async () => {
    const found = await api.push.get();
    setKey(found.key);
    setDevices(found.devices);
    setState(await pushState(found.devices));
  }, []);

  useEffect(() => {
    if (active) load().catch((e: Error) => setError(e.message));
  }, [active, load]);

  async function act(name: string, work: () => Promise<unknown>) {
    setBusy(name);
    setError(undefined);
    setTested(false);
    try {
      await work();
      await load();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn't work");
      await load().catch(() => {});
      return false;
    } finally {
      setBusy(undefined);
    }
  }

  const mine = state?.kind === "on" ? state.device : undefined;
  const others = devices.filter((d) => d.id !== mine?.id);
  const why = state && WHY[state.kind];

  return (
    <section aria-labelledby="notifications" className="space-y-3">
      <header>
        <h2 id="notifications" className="text-base font-semibold tracking-tight">
          Notifications
        </h2>
        <p className={muted}>
          Get told on this device when a task needs you, is ready, or stopped, even with Crosswise
          closed. Nothing shows while you're looking at Crosswise. While you use it on any device, a
          ready task's notification waits 2 minutes, and isn't sent if you open the task.
        </p>
      </header>
      {error && (
        <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
          {error}
        </p>
      )}
      {!state && !error && <p className={muted}>Loading…</p>}
      {why && <p className="text-sm text-amber-700 dark:text-amber-300">{why}</p>}
      {state?.kind === "off" && key && (
        <Button
          variant="primary"
          disabled={busy !== undefined}
          onClick={() => act("on", () => turnOn(key, ALL_KINDS))}
        >
          {busy === "on" ? "Turning on…" : "Turn on for this device"}
        </Button>
      )}
      {mine && (
        <div className="space-y-3 rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Tell this device, {mine.name}, when</legend>
            {KINDS.map(([kind, label, hint]) => (
              <label key={kind} className="flex items-start gap-3 text-sm">
                <input
                  type="checkbox"
                  className="mt-1 size-4 accent-indigo-600"
                  checked={mine.kinds[kind]}
                  disabled={busy !== undefined}
                  onChange={(e) => {
                    const kinds = { ...mine.kinds, [kind]: e.currentTarget.checked };
                    // Shown at once; if saving fails, the reload shows what was kept.
                    setState({ kind: "on", device: { ...mine, kinds } });
                    act(kind, () => turnOn(key ?? "", kinds));
                  }}
                />
                <span>
                  <span className="font-medium">{label}</span>
                  <span className={`block ${muted}`}>{hint}</span>
                </span>
              </label>
            ))}
          </fieldset>
          {mine.lastError && (
            <p className="text-sm text-rose-600 dark:text-rose-400">
              The last one couldn't be sent. {mine.lastError}
            </p>
          )}
          {tested && (
            <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
              Sent. It should show on this device in a few seconds.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy !== undefined}
              onClick={async () => {
                if (await act("test", () => api.push.test(mine.id))) setTested(true);
              }}
            >
              {busy === "test" ? "Sending…" : "Send a test"}
            </Button>
            <Button
              variant="danger"
              disabled={busy !== undefined}
              onClick={() => act("off", () => turnOff(mine))}
            >
              Turn off for this device
            </Button>
          </div>
        </div>
      )}
      {others.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-medium">Other devices that get them</h3>
          <ul className="divide-y divide-zinc-200 rounded-2xl border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
            {others.map((device) => (
              <li key={device.id} className="flex items-center gap-3 p-3">
                <div className="min-w-0 flex-1 text-sm">
                  <span className="block truncate font-medium">{device.name}</span>
                  <span className={`block truncate ${muted}`}>
                    {device.lastError
                      ? `The last one couldn't be sent. ${device.lastError}`
                      : `Added ${relativeTime(device.addedAt)}`}
                  </span>
                </div>
                <Button
                  variant="danger"
                  className="h-8"
                  aria-label={`Remove ${device.name}`}
                  disabled={busy !== undefined}
                  onClick={() => act(device.id, () => api.push.remove(device.id))}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
