import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { encode } from "uqr";
import { api, heldToken, onTailnetAddress, RESTARTED, saveToken, waitForRestart } from "../api";
import type { PhoneCheck, PhoneStatus } from "../types";
import { Button } from "./ui";

/** How often the checks run again while a step waits on you, and for how long. */
const EVERY_MS = 4000;
const WATCH_MS = 2 * 60_000;

const check = <S extends PhoneCheck["step"]>(status: PhoneStatus, step: S) =>
  status.checks.find((c): c is Extract<PhoneCheck, { step: S }> => c.step === step);

/** Every step passes, with a phone on Tailscale: nothing is left to watch for. */
function done(status: PhoneStatus): boolean {
  return status.checks.every((c) => c.ok) && status.phones.some((phone) => phone.online);
}

/** Using Crosswise on a phone: each step checked live, what to do for any that fails, and the link. */
export function PhonePage() {
  const [status, setStatus] = useState<PhoneStatus>();
  const [error, setError] = useState<string>();
  const [checking, setChecking] = useState(false);

  const refresh = useCallback(async () => {
    setChecking(true);
    try {
      setStatus(await api.phone());
      setError(undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't check");
    } finally {
      setChecking(false);
    }
  }, []);

  // Checks run when the page opens, when you come back to it and on Check again. In between they
  // run only for a while, and only while a step still waits on you, such as connecting the phone.
  const watchUntil = useRef(0);
  const settled = useRef(false);
  settled.current = status ? done(status) : false;
  const look = useCallback(() => {
    watchUntil.current = Date.now() + WATCH_MS;
    void refresh();
  }, [refresh]);
  useEffect(() => {
    look();
    const back = () => {
      if (document.visibilityState === "visible") look();
    };
    const timer = setInterval(() => {
      const watching = Date.now() < watchUntil.current && !settled.current;
      if (watching && document.visibilityState === "visible") void refresh();
    }, EVERY_MS);
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
  }, [look, refresh]);

  const here = location.hostname;
  const onThePhone = (status?.name !== undefined && here === status.name) || onTailnetAddress(here);

  return (
    <div className="mx-auto max-w-2xl space-y-6 px-4 py-6 md:px-8">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight">Use on your phone</h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Crosswise runs on this computer. Tailscale lets your own phone reach it privately, from
          anywhere, without opening it to the internet.
        </p>
      </header>

      {error && (
        <div role="alert" className="space-y-2 rounded-xl bg-rose-500/10 p-4 text-sm">
          <p>Couldn't check the steps: {error}</p>
          <Button className="h-8" disabled={checking} onClick={look}>
            Check again
          </Button>
        </div>
      )}
      {!status && !error && (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">Checking Tailscale…</p>
      )}
      {status && onThePhone && <OnThePhone />}
      {status && !onThePhone && <Steps status={status} checking={checking} onCheck={look} />}
    </div>
  );
}

/** Shown when the page is open on the phone itself: the setup worked, so only the install is left. */
function OnThePhone() {
  return (
    <>
      <p className="rounded-xl bg-emerald-500/10 p-4 text-sm">
        You're using Crosswise on this device through Tailscale, so it's set up.
      </p>
      <InstallSteps />
    </>
  );
}

function Steps({
  status,
  checking,
  onCheck,
}: {
  status: PhoneStatus;
  checking: boolean;
  onCheck: () => void;
}) {
  const tailscale = check(status, "tailscale");
  const shared = check(status, "shared");
  const serve = check(status, "serve");
  const token = check(status, "token");
  const sharing = Boolean(tailscale?.ok && shared?.ok && serve?.ok && token?.ok);
  const phone = status.phones.find((p) => p.online) ?? status.phones[0];

  return (
    <>
      <ol aria-label="Steps" className="space-y-3">
        <Step n={1} ok={Boolean(tailscale?.ok)} title={tailscaleTitle(tailscale, status.name)}>
          {tailscale?.problem === "missing" && (
            <p>Get it from tailscale.com/download, open it, and sign in. Then check again.</p>
          )}
          {tailscale?.problem === "signed-out" && <p>Open the Tailscale app and connect.</p>}
          {tailscale?.problem === "no-name" && (
            <p>
              In the Tailscale admin console, open DNS and turn on MagicDNS, so this computer gets a
              name like mac.tail1234.ts.net.
            </p>
          )}
        </Step>
        <Step
          n={2}
          ok={sharing}
          title={
            sharing ? "Crosswise is shared with your devices" : "Share Crosswise with your devices"
          }
          pending={!tailscale?.ok}
        >
          {status.access?.button ? (
            <ShareButton status={status} onDone={onCheck} />
          ) : tailscale?.ok && serve?.problem === "other" ? (
            <>
              <p>
                Tailscale already shares port {serve.port} on this computer for something else, so
                Crosswise left it alone. Stop Crosswise and start it on another port:
              </p>
              <Command text={`CROSSWISE_TAILSCALE_PORT=${serve.port + 1} pnpm start --phone`} />
            </>
          ) : tailscale?.ok && serve?.problem === "unknown" ? (
            <p>Couldn't read Tailscale Serve's settings. Updating Tailscale may help.</p>
          ) : (
            <>
              <p>Stop Crosswise, then start it with:</p>
              <Command text="pnpm start --phone" />
              <p>
                It shares Crosswise with your own Tailscale devices only, never the internet, and
                makes an access token. If it says Serve isn't enabled, open the link it prints, turn
                on Serve with HTTPS, leave Funnel off, and run it again.
              </p>
            </>
          )}
        </Step>
        <Step
          n={3}
          ok={phone?.online === true}
          title={
            phone
              ? `${phone.name} is ${phone.online ? "on Tailscale" : "off Tailscale"}`
              : "Put Tailscale on your phone"
          }
        >
          {phone ? (
            <p>Open Tailscale on {phone.name} and connect.</p>
          ) : (
            <p>
              Install Tailscale from the Play Store or the App Store, and sign in with the same
              account as this computer.
            </p>
          )}
        </Step>
      </ol>

      <Button className="h-8" disabled={checking} onClick={onCheck}>
        {checking ? "Checking…" : "Check again"}
      </Button>

      {sharing && status.url && <OpenOnPhone url={status.url} />}
      {sharing && <InstallSteps />}
      {sharing && <CantOpen fallback={status.fallback} />}
      {sharing && status.access?.button && <StopSharing onDone={onCheck} />}
    </>
  );
}

const RESTART_NOTE =
  "Crosswise restarts to do this, which takes a few seconds. Commands running in Terminal stop, and a running task starts again.";

/**
 * Turns phone access on or off with a restart of Crosswise, as `pnpm start --phone` and
 * `--no-phone` do, then checks again once it's back.
 */
function useSwitch(onDone: () => void) {
  const [state, setState] = useState<"idle" | "confirm" | "restarting">("idle");
  const [error, setError] = useState<string>();
  const run = async (on: boolean, port?: number) => {
    setState("restarting");
    setError(undefined);
    try {
      const { token } = await api.phoneAccess(on, port);
      // Every request needs the token from now on, so this browser keeps it.
      if (token) saveToken(token);
      if (!(await waitForRestart())) {
        setError(
          "Crosswise hasn't come back after a minute. Look at the terminal where you ran pnpm start.",
        );
      } else {
        window.dispatchEvent(new Event(RESTARTED));
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't restart Crosswise");
    }
    setState("idle");
    onDone();
  };
  return { state, setState, error, run };
}

/** Tailscale's own message, with its sign-in link to turn Serve on made a link. */
function TailscaleSaid({ text }: { text: string }) {
  const parts = text.split(/(https:\/\/login\.tailscale\.com\/[^\s]+)/);
  return (
    <p className="whitespace-pre-wrap break-words">
      {parts.map((part, i) =>
        i % 2 ? (
          <a key={part} href={part} target="_blank" rel="noreferrer" className="underline">
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </p>
  );
}

function ShareButton({ status, onDone }: { status: PhoneStatus; onDone: () => void }) {
  const { state, setState, error, run } = useSwitch(onDone);
  const serve = check(status, "serve");
  const access = status.access;
  // A port to move to: the one start found free, or the next one when Serve's is taken.
  const port = access?.port ?? (serve?.problem === "other" ? serve.port + 1 : undefined);
  if (state === "restarting") {
    return <p role="status">Restarting Crosswise to turn on phone access…</p>;
  }
  return (
    <>
      {(access?.error || error) && (
        <div role="alert" className="space-y-1 rounded-lg bg-rose-500/10 p-3">
          <p className="font-medium">Couldn't turn on phone access.</p>
          <TailscaleSaid text={error ?? access?.error ?? ""} />
        </div>
      )}
      {serve?.problem === "unknown" && (
        <p>Couldn't read Tailscale Serve's settings. Updating Tailscale may help.</p>
      )}
      <p>
        It shares Crosswise with your own Tailscale devices only, never the internet, and makes an
        access token for them.
      </p>
      {state === "confirm" ? (
        <div className="space-y-2 rounded-lg bg-zinc-100 p-3 dark:bg-zinc-900">
          <p>{RESTART_NOTE}</p>
          <div className="flex flex-wrap gap-2">
            <Button className="h-8" variant="primary" onClick={() => void run(true, port)}>
              Turn on and restart
            </Button>
            <Button className="h-8" onClick={() => setState("idle")}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button className="h-8" variant="primary" onClick={() => setState("confirm")}>
          {port
            ? `Use port ${port} instead`
            : access?.error || error
              ? "Try again"
              : "Turn on phone access"}
        </Button>
      )}
    </>
  );
}

function StopSharing({ onDone }: { onDone: () => void }) {
  const { state, setState, error, run } = useSwitch(onDone);
  return (
    <section aria-label="Stop sharing" className="space-y-2 text-sm">
      <h2 className="font-medium">Stop sharing with your devices</h2>
      {error && (
        <p role="alert" className="text-rose-700 dark:text-rose-300">
          {error}
        </p>
      )}
      {state === "restarting" ? (
        <p role="status">Restarting Crosswise to turn off phone access…</p>
      ) : state === "confirm" ? (
        <div className="space-y-2 rounded-lg bg-zinc-100 p-3 dark:bg-zinc-900">
          <p>Your phone and other devices lose access until you turn it on again. {RESTART_NOTE}</p>
          <div className="flex flex-wrap gap-2">
            <Button className="h-8" variant="danger" onClick={() => void run(false)}>
              Turn off and restart
            </Button>
            <Button className="h-8" onClick={() => setState("idle")}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button className="h-8" onClick={() => setState("confirm")}>
          Turn off phone access
        </Button>
      )}
    </section>
  );
}

function tailscaleTitle(tailscale: PhoneCheck | undefined, name: string | undefined): string {
  if (tailscale?.ok) return `Tailscale is on, as ${name ?? "this computer"}`;
  if (tailscale?.step === "tailscale" && tailscale.problem === "missing")
    return "Install Tailscale on this computer";
  if (tailscale?.step === "tailscale" && tailscale.problem === "no-name")
    return "Give this computer a Tailscale name";
  return "Sign in to Tailscale on this computer";
}

function Step({
  n,
  ok,
  title,
  pending,
  children,
}: {
  n: number;
  ok: boolean;
  title: string;
  /** Waits on an earlier step, so what to do isn't shown yet. */
  pending?: boolean;
  children?: ReactNode;
}) {
  return (
    <li className="flex gap-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
      <span
        aria-hidden
        className={`flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
          ok
            ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
            : "bg-amber-500/15 text-amber-800 dark:text-amber-300"
        }`}
      >
        {ok ? "✓" : n}
      </span>
      <div className="min-w-0 flex-1 space-y-2 text-sm">
        <p className="font-medium">
          {title}
          <span className="sr-only">{ok ? ": done" : ": to do"}</span>
        </p>
        {!ok && !pending && children}
      </div>
    </li>
  );
}

/** A command to type on this computer, with a button that copies it. */
function Command({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg bg-zinc-100 px-3 py-2 dark:bg-zinc-900">
      <code className="min-w-0 flex-1 font-mono text-[13px] break-all">{text}</code>
      <CopyButton text={text} label="Copy command" />
    </div>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <Button className="h-7 shrink-0 px-2 text-xs" aria-label={label} onClick={() => void copy()}>
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}

/** The link, and a QR code that carries the access token so the phone signs in by itself. */
function OpenOnPhone({ url }: { url: string }) {
  const [qr, setQr] = useState(false);
  const token = heldToken();
  const link = token ? `${url}#token=${encodeURIComponent(token)}` : url;
  return (
    <section aria-label="Open it on your phone" className="space-y-3">
      <h2 className="text-sm font-medium">Open it on your phone</h2>
      <div className="flex items-center gap-2 rounded-lg bg-zinc-100 px-3 py-2 dark:bg-zinc-900">
        <a
          href={url}
          className="min-w-0 flex-1 text-sm font-medium break-all underline-offset-2 hover:underline"
        >
          {url}
        </a>
        <CopyButton text={url} label="Copy link" />
      </div>
      {qr ? (
        <div className="space-y-2">
          <QrCode text={link} label="QR code for your phone" />
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Scan it with your phone's camera.{" "}
            {token
              ? "It carries your access token, so the phone signs in by itself: show it only to your own phone."
              : ""}
          </p>
          <Button className="h-8" onClick={() => setQr(false)}>
            Hide QR code
          </Button>
        </div>
      ) : (
        <Button className="h-8" variant="primary" onClick={() => setQr(true)}>
          Show QR code
        </Button>
      )}
    </section>
  );
}

function QrCode({ text, label }: { text: string; label: string }) {
  const { data, size } = encode(text, { ecc: "M", border: 2 });
  let path = "";
  data.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) path += `M${x} ${y}h1v1h-1z`;
    });
  });
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="size-56 rounded-lg bg-white"
    >
      <path d={path} fill="#000" />
    </svg>
  );
}

function InstallSteps() {
  return (
    <section aria-label="Add it to your home screen" className="space-y-2 text-sm">
      <h2 className="font-medium">Add it to your home screen</h2>
      <p>
        <span className="font-medium">Android, in Chrome:</span> open the ⋮ menu, then Install app
        or Add to Home screen.
      </p>
      <p>
        <span className="font-medium">iPhone, in Safari:</span> tap Share, then Add to Home Screen.
        The home screen app asks for the access token once, since iPhone keeps it apart from Safari.
      </p>
      <p>Then, in the app, turn on notifications under Settings to hear when a task needs you.</p>
    </section>
  );
}

/** For a phone that reaches Tailscale but can't open the name link. */
function CantOpen({ fallback }: { fallback: string | undefined }) {
  return (
    <details className="rounded-xl border border-zinc-200 p-4 text-sm dark:border-zinc-800">
      <summary className="cursor-pointer font-medium">Phone can't open the link?</summary>
      <div className="mt-2 space-y-2">
        <p>Usually the phone can't look up the name. On Android, try these in order:</p>
        <ol className="list-decimal space-y-1 pl-5">
          <li>Settings, Private DNS: Off or Automatic.</li>
          <li>Chrome, Privacy and security, Use secure DNS: off.</li>
          <li>Tailscale app, Use Tailscale DNS: on. Then turn Tailscale off and on.</li>
        </ol>
        {fallback && (
          <>
            <p>Or use the link by Tailscale address, which needs no name lookup:</p>
            <div className="flex items-center gap-2 rounded-lg bg-zinc-100 px-3 py-2 dark:bg-zinc-900">
              <code className="min-w-0 flex-1 font-mono text-[13px] break-all">{fallback}</code>
              <CopyButton text={fallback} label="Copy address link" />
            </div>
          </>
        )}
      </div>
    </details>
  );
}

export default PhonePage;
