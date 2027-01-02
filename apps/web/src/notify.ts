import { api, type PushDevice, type PushKinds } from "./api";

export const ALL_KINDS: PushKinds = { needsYou: true, ready: true, stopped: true };

/** Whether this device can get notifications, and if not, what the person can do about it. */
export type PushState =
  | { kind: "unsupported" }
  /** Opened over plain http, such as the Tailscale IP link: browsers allow push only over https. */
  | { kind: "insecure" }
  /** iPhone and iPad allow push only in an app added to the Home Screen. */
  | { kind: "install" }
  | { kind: "blocked" }
  | { kind: "off" }
  | { kind: "on"; device: PushDevice };

const apple = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const installed = () =>
  matchMedia("(display-mode: standalone)").matches ||
  (navigator as { standalone?: boolean }).standalone === true;

/** The service worker, once ready; none in a dev build, where it isn't registered. */
async function worker(): Promise<ServiceWorkerRegistration | undefined> {
  const found = await navigator.serviceWorker.getRegistration();
  return found ? navigator.serviceWorker.ready : undefined;
}

/** The id the server gives this browser's subscription, worked out the same way. */
export async function deviceId(endpoint: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(hash)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** A name the person recognises in the device list, such as "Chrome on Android". */
export function deviceName(agent = navigator.userAgent): string {
  const browser = /Edg\//.test(agent)
    ? "Edge"
    : /SamsungBrowser/.test(agent)
      ? "Samsung Internet"
      : /Firefox|FxiOS/.test(agent)
        ? "Firefox"
        : /Chrome|CriOS/.test(agent)
          ? "Chrome"
          : /Safari/.test(agent)
            ? "Safari"
            : "A browser";
  const system = /Android/.test(agent)
    ? "Android"
    : /iPhone/.test(agent)
      ? "iPhone"
      : /iPad/.test(agent)
        ? "iPad"
        : /Mac OS X|Macintosh/.test(agent)
          ? "Mac"
          : /Windows/.test(agent)
            ? "Windows"
            : /Linux|CrOS/.test(agent)
              ? "Linux"
              : "";
  return system ? `${browser} on ${system}` : browser;
}

export async function pushState(devices: PushDevice[]): Promise<PushState> {
  if (!isSecureContext) return { kind: "insecure" };
  if (apple() && !installed() && !("PushManager" in window)) return { kind: "install" };
  if (
    !("serviceWorker" in navigator) ||
    !("PushManager" in window) ||
    !("Notification" in window)
  ) {
    return { kind: "unsupported" };
  }
  if (Notification.permission === "denied") return { kind: "blocked" };
  const subscription = await (await worker())?.pushManager.getSubscription();
  if (!subscription) return { kind: "off" };
  const id = await deviceId(subscription.endpoint);
  const device = devices.find((d) => d.id === id);
  // Subscribed in the browser, but Crosswise no longer has it: turning on again adds it back.
  return device && Notification.permission === "granted" ? { kind: "on", device } : { kind: "off" };
}

/**
 * Asks for permission, subscribes and tells Crosswise. Call it straight from a tap, before any
 * other wait: some browsers only show the permission prompt for a tap.
 */
export async function turnOn(key: string, kinds: PushKinds): Promise<PushDevice> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error(
      permission === "denied"
        ? "Notifications are blocked for Crosswise in this browser."
        : "Notifications weren't allowed. Press Turn on again and choose Allow.",
    );
  }
  const registration = await worker();
  if (!registration) throw new Error("This page runs without its service worker, so it can't.");
  const options = { userVisibleOnly: true, applicationServerKey: key };
  let subscription = await registration.pushManager.getSubscription();
  // A subscription made with another key, as after Crosswise's notification file was reset.
  if (subscription && keyOf(subscription) !== key) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe(options);
  return api.push.add(subscription.toJSON(), deviceName() + (installed() ? " app" : ""), kinds);
}

export async function turnOff(device: PushDevice): Promise<void> {
  await api.push.remove(device.id).catch(() => {});
  await (await (await worker())?.pushManager.getSubscription())?.unsubscribe();
}

function keyOf(subscription: PushSubscription): string {
  const key = subscription.options.applicationServerKey;
  if (!key) return "";
  let text = "";
  for (const byte of new Uint8Array(key)) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
