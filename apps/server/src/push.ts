import {
  createCipheriv,
  createECDH,
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  type JsonWebKey,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { QueueItem, QueueStatus } from "./queue/types.js";
import type { TaskChange, TaskStatus, TaskView } from "./tasks.js";

/** What a device can be told about. Each device turns each kind on or off. */
export const KINDS = ["needsYou", "ready", "stopped"] as const;
export type Kind = (typeof KINDS)[number];
export type Kinds = Record<Kind, boolean>;

/** A device that gets notifications, as the app sees it. The endpoint itself is never shown. */
export interface DeviceView {
  id: string;
  name: string;
  kinds: Kinds;
  addedAt: number;
  /** Why the last notification to it couldn't be sent. */
  lastError?: string;
}

export interface Subscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

interface Device extends DeviceView {
  endpoint: string;
  p256dh: string;
  auth: string;
}

interface Saved {
  v: 1;
  /** The private key push services check each send against, made once on this computer. */
  vapid: JsonWebKey;
  devices: Device[];
}

/** What a notification says and where a tap on it goes. */
export interface Message {
  title: string;
  body: string;
  /** Replaces an earlier notification about the same task instead of stacking another. */
  tag: string;
  /** A path in the app, such as /#/p/%2Fhome%2Fshop/tasks/q1. */
  url: string;
}

export class PushError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const MAX_DEVICES = 20;
/**
 * The push services of Chrome, Edge, Firefox and Safari. A subscription naming any other host is
 * refused, so a request can't make Crosswise post to a computer of its choosing.
 */
const SERVICES = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  "push.services.mozilla.com",
  "web.push.apple.com",
  ".notify.windows.com",
  ".push.apple.com",
];
/** Sent to push services as the contact for this app; they ask for one, and it names no person. */
const CONTACT = "https://github.com/Mitanshu21/crosswise";
/** A push service keeps a message this long for a device that's off, then drops it. */
const TTL_SECONDS = 12 * 60 * 60;
/** The app says it's in use every 30 seconds; after this long without word, nobody is there. */
const PRESENT_MS = 45_000;
/** How long a finished task's notice waits while the person is at Crosswise, in case they see it. */
export const HOLD_MS = 2 * 60_000;

const b64 = (buffer: Buffer) => buffer.toString("base64url");
const unb64 = (text: string) => Buffer.from(text, "base64url");
const deviceId = (endpoint: string) =>
  createHash("sha256").update(endpoint).digest("hex").slice(0, 16);

/** The content key and nonce both sides work out from the shared secret (RFC 8291, section 3). */
export function contentKeys(input: {
  shared: Buffer;
  auth: Buffer;
  browserPublic: Buffer;
  serverPublic: Buffer;
  salt: Buffer;
}): { ikm: Buffer; cek: Buffer; nonce: Buffer } {
  const info = Buffer.concat([
    Buffer.from("WebPush: info\0"),
    input.browserPublic,
    input.serverPublic,
  ]);
  const ikm = Buffer.from(hkdfSync("sha256", input.shared, input.auth, info, 32));
  const derive = (label: string, length: number) =>
    Buffer.from(hkdfSync("sha256", ikm, input.salt, `Content-Encoding: ${label}\0`, length));
  return { ikm, cek: derive("aes128gcm", 16), nonce: derive("nonce", 12) };
}

/**
 * Encrypts a message for one subscription, as RFC 8291 says: a fresh key pair and salt each time,
 * so only the browser holding the subscription's private key can read it, not the push service.
 */
export function encrypt(
  plaintext: Buffer,
  subscription: { p256dh: Buffer; auth: Buffer },
  fixed: { salt?: Buffer; privateKey?: Buffer } = {},
): Buffer {
  const server = createECDH("prime256v1");
  if (fixed.privateKey) server.setPrivateKey(fixed.privateKey);
  else server.generateKeys();
  const serverPublic = server.getPublicKey();
  const salt = fixed.salt ?? randomBytes(16);
  const { cek, nonce } = contentKeys({
    shared: server.computeSecret(subscription.p256dh),
    auth: subscription.auth,
    browserPublic: subscription.p256dh,
    serverPublic,
    salt,
  });
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  // One record, so the padding delimiter is 2 and nothing follows it.
  const body = Buffer.concat([
    cipher.update(plaintext),
    cipher.update(Buffer.of(2)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(21);
  salt.copy(header);
  header.writeUInt32BE(4096, 16);
  header[20] = serverPublic.length;
  return Buffer.concat([header, serverPublic, body]);
}

/** The Authorization header that tells a push service these messages come from this Crosswise. */
export function vapid(endpoint: string, key: KeyObject, publicKey: string, now: number): string {
  const part = (value: object) => b64(Buffer.from(JSON.stringify(value)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + TTL_SECONDS,
    sub: CONTACT,
  })}`;
  const signature = sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${unsigned}.${b64(signature)}, k=${publicKey}`;
}

/** Checks a subscription from a browser, so only a real push service is ever posted to. */
export function checkSubscription(value: unknown): Subscription {
  const sub = value as Partial<Subscription> | null;
  const endpoint = typeof sub?.endpoint === "string" ? sub.endpoint : "";
  let url: URL | undefined;
  try {
    url = endpoint.length <= 2048 ? new URL(endpoint) : undefined;
  } catch {}
  if (url?.protocol !== "https:" || url.username || url.password || url.port) {
    throw new PushError(400, "The subscription needs an https push address");
  }
  const host = url.hostname;
  if (!SERVICES.some((s) => (s.startsWith(".") ? host.endsWith(s) : host === s))) {
    throw new PushError(
      400,
      `This browser's push service (${host}) isn't one Crosswise knows. Use Chrome, Edge, Firefox or Safari.`,
    );
  }
  const p256dh = typeof sub?.keys?.p256dh === "string" ? unb64(sub.keys.p256dh) : Buffer.alloc(0);
  const auth = typeof sub?.keys?.auth === "string" ? unb64(sub.keys.auth) : Buffer.alloc(0);
  try {
    if (auth.length !== 16 || p256dh.length !== 65) throw new Error();
    const probe = createECDH("prime256v1");
    probe.generateKeys();
    probe.computeSecret(p256dh);
  } catch {
    throw new PushError(400, "The subscription's keys aren't valid");
  }
  return { endpoint, keys: { p256dh: b64(p256dh), auth: b64(auth) } };
}

const checkKinds = (value: unknown): Kinds => {
  const kinds = value as Partial<Record<string, unknown>> | null;
  if (
    !kinds ||
    typeof kinds !== "object" ||
    Object.keys(kinds).some((k) => !(KINDS as readonly string[]).includes(k)) ||
    KINDS.some((k) => typeof kinds[k] !== "boolean")
  ) {
    throw new PushError(400, "kinds must give needsYou, ready and stopped as true or false");
  }
  return { needsYou: kinds.needsYou, ready: kinds.ready, stopped: kinds.stopped } as Kinds;
};

const view = ({ id, name, kinds, addedAt, lastError }: Device): DeviceView => ({
  id,
  name,
  kinds,
  addedAt,
  ...(lastError ? { lastError } : {}),
});

const first = (text: string, max = 120) => {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
const folderName = (folder: string) => folder.split("/").filter(Boolean).at(-1) ?? folder;

/** What a chat's new status is worth saying, if anything. */
function forTask(task: TaskView): [Kind, string] | undefined {
  const brief = task.origin === "brief";
  switch (task.status) {
    case "needs_you":
      return ["needsYou", "Waiting for your OK"];
    case "done":
      return ["ready", brief ? "Morning brief ready" : "Answer ready"];
    case "disputed":
      return ["ready", "Answer ready, the AIs disagree on part"];
    case "failed":
      return ["stopped", brief ? "Morning brief couldn't finish" : "Couldn't answer"];
    default:
      return undefined;
  }
}

/** What a coding task's new status is worth saying, if anything. */
function forItem(item: QueueItem): [Kind, string] | undefined {
  switch (item.status) {
    case "blocked":
      return ["needsYou", "Task waiting for you"];
    case "ready":
      return ["ready", "Ready to merge"];
    case "parked":
      return ["stopped", "Task stopped"];
    default:
      return undefined;
  }
}

export interface PushOptions {
  file: string;
  /** Stands in for fetch in tests. */
  post?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * Notifications to the person's phone and computers through their browser's push service, when
 * a task needs them, is ready or stopped. Each device picks what it hears about.
 */
export class Push {
  readonly publicKey: string;
  readonly #file: string;
  readonly #key: KeyObject;
  readonly #devices: Device[];
  readonly #vapid: JsonWebKey;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  /** The last status seen of each chat and coding task, so only a change is told. */
  readonly #seen = new Map<string, TaskStatus | QueueStatus>();
  /** When the app last said it was in use, and the task it had open. */
  #presentAt = Number.NEGATIVE_INFINITY;
  #looking: string | undefined;
  /** Finished tasks' notices waiting while the person is at Crosswise, by task. */
  readonly #held = new Map<string, ReturnType<typeof setTimeout>>();
  #saving: Promise<void> = Promise.resolve();

  private constructor(options: PushOptions, saved: Saved) {
    this.#file = options.file;
    this.#fetch = options.post ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((message) => console.warn(`[crosswise] ${message}`));
    this.#vapid = saved.vapid;
    this.#devices = saved.devices;
    this.#key = createPrivateKey({ key: saved.vapid, format: "jwk" });
    this.publicKey = b64(
      Buffer.concat([Buffer.of(4), unb64(saved.vapid.x ?? ""), unb64(saved.vapid.y ?? "")]),
    );
  }

  /** Loads the devices and key, making the key the first time. */
  static async open(options: PushOptions): Promise<Push> {
    let saved: Saved | undefined;
    try {
      saved = JSON.parse(await readFile(options.file, "utf8")) as Saved;
      if (saved?.v !== 1 || !saved.vapid?.d || !Array.isArray(saved.devices)) {
        throw new Error(`${options.file} isn't a notifications file Crosswise wrote`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      saved = { v: 1, vapid: privateKey.export({ format: "jwk" }), devices: [] };
    }
    const push = new Push(options, saved);
    await push.#save();
    return push;
  }

  devices(): DeviceView[] {
    return this.#devices.map(view);
  }

  /** Adds this browser, or updates what it hears about if it's already here. */
  async add(subscription: unknown, name: unknown, kinds: unknown): Promise<DeviceView> {
    const sub = checkSubscription(subscription);
    const chosen = checkKinds(kinds);
    const label = typeof name === "string" ? name.trim().slice(0, 60) : "";
    const id = deviceId(sub.endpoint);
    const found = this.#devices.find((d) => d.id === id);
    const device: Device = found ?? {
      id,
      endpoint: sub.endpoint,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
      name: "",
      kinds: chosen,
      addedAt: this.#now(),
    };
    Object.assign(device, {
      name: label || "A browser",
      kinds: chosen,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
    });
    if (!found) {
      this.#devices.push(device);
      // The oldest go first: a browser that was reset leaves its old subscription behind.
      this.#devices.splice(0, Math.max(0, this.#devices.length - MAX_DEVICES));
    }
    await this.#save();
    return view(device);
  }

  async remove(id: string): Promise<boolean> {
    const at = this.#devices.findIndex((d) => d.id === id);
    if (at < 0) return false;
    this.#devices.splice(at, 1);
    await this.#save();
    return true;
  }

  /** Sends a test to one device and says what its push service answered. */
  async test(id: string): Promise<DeviceView> {
    const device = this.#devices.find((d) => d.id === id);
    if (!device) throw new PushError(404, "That device no longer gets notifications");
    await this.#post(device, {
      title: "Notifications work",
      body: "Crosswise will tell you here when a task needs you, is ready, or stopped.",
      tag: "test",
      url: "/#/settings",
    });
    if (device.lastError) throw new PushError(502, device.lastError);
    return view(device);
  }

  /** Hears every change the app hears, and tells the devices about the ones worth it. */
  observe(change: TaskChange | { kind: "queue"; queue: { items: QueueItem[] } }): void {
    if (change.kind === "task") {
      const { task } = change;
      if (!this.#changed(`t:${task.id}`, task.status)) return;
      // Whatever was waiting about this task is out of date now.
      this.#drop(task.id);
      const said = forTask(task);
      if (!said) return;
      const where = task.project ? `${folderName(task.project)} · ` : "";
      const url = task.project
        ? `/#/p/${encodeURIComponent(task.project)}/tasks/a/${encodeURIComponent(task.id)}`
        : `/#/chats/${encodeURIComponent(task.id)}`;
      this.#tell(said[0], {
        title: `${where}${said[1]}`,
        body: first(task.ask),
        tag: task.id,
        url,
      });
    } else if (change.kind === "queue") {
      const here = new Set<string>();
      for (const item of change.queue.items) {
        here.add(`q:${item.id}`);
        if (!this.#changed(`q:${item.id}`, item.status)) continue;
        this.#drop(item.id);
        const said = forItem(item);
        if (!said) continue;
        this.#tell(said[0], {
          title: `${folderName(item.project)} · ${said[1]}`,
          body: first(item.ask),
          tag: item.id,
          url: `/#/p/${encodeURIComponent(item.project)}/tasks/${encodeURIComponent(item.id)}`,
        });
      }
      for (const key of this.#seen.keys())
        if (key.startsWith("q:") && !here.has(key)) this.#seen.delete(key);
    }
  }

  /**
   * The app, open and in front on some device, says so, with the task it shows. While it does, a
   * finished task waits a little before it's told, and isn't told once it's been opened.
   */
  present(looking?: string): void {
    this.#presentAt = this.#now();
    this.#looking = looking;
    if (looking) this.#drop(looking);
  }

  #here(): boolean {
    return this.#now() - this.#presentAt < PRESENT_MS;
  }

  #drop(tag: string): void {
    clearTimeout(this.#held.get(tag));
    this.#held.delete(tag);
  }

  /** True when the status moved from another one seen before, not on the first sight. */
  #changed(key: string, status: TaskStatus | QueueStatus): boolean {
    const before = this.#seen.get(key);
    this.#seen.delete(key);
    this.#seen.set(key, status);
    if (this.#seen.size > 5000) this.#seen.delete(this.#seen.keys().next().value as string);
    return before !== undefined && before !== status;
  }

  #tell(kind: Kind, message: Message): void {
    // A finished task can wait while the person is here; a question or a failure can't.
    if (kind === "ready" && this.#here()) {
      if (this.#looking === message.tag) return;
      const timer = setTimeout(() => {
        this.#held.delete(message.tag);
        if (!(this.#here() && this.#looking === message.tag)) this.#send(kind, message);
      }, HOLD_MS);
      timer.unref?.();
      this.#held.set(message.tag, timer);
      return;
    }
    this.#send(kind, message);
  }

  #send(kind: Kind, message: Message): void {
    const to = this.#devices.filter((d) => d.kinds[kind]);
    if (to.length === 0) return;
    void Promise.all(to.map((d) => this.#post(d, message, kind === "needsYou")))
      .then(() => this.#save())
      .catch((error) => this.#log(`could not save the notification devices: ${error}`));
  }

  /** Posts to one device's push service; forgets the device when the service says it's gone. */
  async #post(device: Device, message: Message, urgent = false): Promise<void> {
    const body = encrypt(Buffer.from(JSON.stringify(message)), {
      p256dh: unb64(device.p256dh),
      auth: unb64(device.auth),
    });
    let problem: string | undefined;
    try {
      const response = await this.#fetch(device.endpoint, {
        method: "POST",
        headers: {
          authorization: vapid(device.endpoint, this.#key, this.publicKey, this.#now()),
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          ttl: String(TTL_SECONDS),
          urgency: urgent ? "high" : "normal",
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 404 || response.status === 410) {
        const at = this.#devices.indexOf(device);
        if (at >= 0) this.#devices.splice(at, 1);
        device.lastError = "This device turned notifications off, so it was removed.";
        return;
      }
      if (!response.ok) {
        const text = (await response.text().catch(() => "")).slice(0, 200).trim();
        problem = `The push service answered ${response.status}${text ? `: ${text}` : ""}`;
      }
    } catch (error) {
      problem = `Couldn't reach the push service: ${error instanceof Error ? error.message : error}`;
    }
    if (problem) {
      device.lastError = problem;
      this.#log(`notification to ${device.name} not sent: ${problem}`);
    } else delete device.lastError;
  }

  /** Saves in order, to a file only this account can read, as the key is private. */
  #save(): Promise<void> {
    const saved: Saved = { v: 1, vapid: this.#vapid, devices: this.#devices };
    const text = `${JSON.stringify(saved, null, 2)}\n`;
    const file = this.#file;
    this.#saving = this.#saving
      .catch(() => {})
      .then(async () => {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        const temporary = `${file}.${process.pid}.tmp`;
        await writeFile(temporary, text, { mode: 0o600 });
        await rename(temporary, file);
      });
    return this.#saving;
  }
}
