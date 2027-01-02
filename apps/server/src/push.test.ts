import { createDecipheriv, createECDH, createPublicKey, verify } from "node:crypto";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  checkSubscription,
  contentKeys,
  encrypt,
  HOLD_MS,
  type Message,
  Push,
  vapid,
} from "./push.js";
import type { QueueItem } from "./queue/types.js";
import type { TaskView } from "./tasks.js";

const unb64 = (text: string) => Buffer.from(text, "base64url");
const keyPair = (privateKey?: string) => {
  const ecdh = createECDH("prime256v1");
  if (privateKey) ecdh.setPrivateKey(unb64(privateKey));
  else ecdh.generateKeys();
  return ecdh;
};

/** A browser's side of a subscription: the keys only it holds, and what it gives the server. */
function browser(endpoint = "https://fcm.googleapis.com/fcm/send/abc123") {
  const ecdh = keyPair();
  const auth = Buffer.alloc(16, 7);
  return {
    ecdh,
    auth,
    subscription: {
      endpoint,
      keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
    },
    /** Reads a message as the browser does, from the server's key in the header. */
    decrypt(body: Buffer): Message {
      const salt = body.subarray(0, 16);
      expect(body.readUInt32BE(16)).toBe(4096);
      const idLength = body[20] ?? 0;
      const serverPublic = body.subarray(21, 21 + idLength);
      const { cek, nonce } = contentKeys({
        shared: ecdh.computeSecret(serverPublic),
        auth,
        browserPublic: ecdh.getPublicKey(),
        serverPublic,
        salt,
      });
      const sealed = body.subarray(21 + idLength);
      const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
      decipher.setAuthTag(sealed.subarray(-16));
      const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
      expect(plain.at(-1)).toBe(2);
      return JSON.parse(plain.subarray(0, -1).toString());
    },
  };
}

describe("encryption", () => {
  it("works out the keys the RFC 8291 example gives", () => {
    // Appendix A of RFC 8291.
    const server = keyPair("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw");
    const agent = keyPair("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94");
    const shared = server.computeSecret(agent.getPublicKey());
    expect(shared.toString("base64url")).toBe("kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs");
    const keys = contentKeys({
      shared,
      auth: unb64("BTBZMqHH6r4Tts7J_aSIgg"),
      browserPublic: agent.getPublicKey(),
      serverPublic: server.getPublicKey(),
      salt: unb64("DGv6ra1nlYgDCS1FRnbzlw"),
    });
    expect(keys.ikm.toString("base64url")).toBe("S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg");
    expect(keys.cek.toString("base64url")).toBe("oIhVW04MRdy2XN9CiKLxTg");
    expect(keys.nonce.toString("base64url")).toBe("4h_95klXJ5E_qnoN");
  });

  it("makes a message only the browser can read, with a fresh key and salt each time", () => {
    const b = browser();
    const keys = { p256dh: b.ecdh.getPublicKey(), auth: b.auth };
    const message = { title: "shop · Ready to merge", body: "Add dark mode", tag: "q1", url: "/" };
    const one = encrypt(Buffer.from(JSON.stringify(message)), keys);
    const two = encrypt(Buffer.from(JSON.stringify(message)), keys);
    expect(b.decrypt(one)).toEqual(message);
    expect(one.subarray(0, 16).equals(two.subarray(0, 16))).toBe(false);
    expect(one.subarray(21, 86).equals(two.subarray(21, 86))).toBe(false);
    // Another browser can't read it.
    expect(() => browser().decrypt(one)).toThrow();
    // Nor can anyone who changed a byte.
    one[one.length - 20] = (one[one.length - 20] ?? 0) ^ 1;
    expect(() => b.decrypt(one)).toThrow();
  });
});

describe("the sender's signature", () => {
  it("signs for the push service's origin, with the app's key, for 12 hours", async () => {
    const file = join(await mkdtemp(join(tmpdir(), "push-")), "push.json");
    const push = await Push.open({ file });
    const jwk = JSON.parse(await readFile(file, "utf8")).vapid;
    const { createPrivateKey } = await import("node:crypto");
    const header = vapid(
      "https://fcm.googleapis.com/fcm/send/abc",
      createPrivateKey({ key: jwk, format: "jwk" }),
      push.publicKey,
      1_700_000_000_000,
    );
    const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(header) ?? [];
    expect(key).toBe(push.publicKey);
    expect(unb64(push.publicKey)).toHaveLength(65);
    const [h, c, s] = (token ?? "").split(".");
    expect(JSON.parse(unb64(h ?? "").toString())).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(unb64(c ?? "").toString())).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: 1_700_000_000 + 43_200,
      sub: "https://github.com/Mitanshu21/crosswise",
    });
    const publicKey = createPublicKey({ key: { ...jwk, d: undefined }, format: "jwk" });
    const signed = Buffer.from(`${h}.${c}`);
    const signature = unb64(s ?? "");
    expect(verify("sha256", signed, { key: publicKey, dsaEncoding: "ieee-p1363" }, signature)).toBe(
      true,
    );
    signature[0] = (signature[0] ?? 0) ^ 1;
    expect(verify("sha256", signed, { key: publicKey, dsaEncoding: "ieee-p1363" }, signature)).toBe(
      false,
    );
  });
});

describe("subscriptions", () => {
  it("takes only the push services of real browsers, over https", () => {
    const { subscription } = browser();
    for (const endpoint of [
      "https://fcm.googleapis.com/fcm/send/x",
      "https://updates.push.services.mozilla.com/wpush/v2/x",
      "https://web.push.apple.com/QAB",
      "https://wns2-par02p.notify.windows.com/w/?token=x",
    ]) {
      expect(checkSubscription({ ...subscription, endpoint }).endpoint).toBe(endpoint);
    }
    for (const endpoint of [
      "http://fcm.googleapis.com/fcm/send/x",
      "https://fcm.googleapis.com.evil.example/x",
      "https://evil.example/fcm.googleapis.com",
      "https://notify.windows.com.evil.example/x",
      "https://fcm.googleapis.com:8443/x",
      "https://user@fcm.googleapis.com/x",
      "https://127.0.0.1/x",
      "not a url",
      `https://fcm.googleapis.com/${"x".repeat(2100)}`,
    ]) {
      expect(() => checkSubscription({ ...subscription, endpoint }), endpoint).toThrow();
    }
    const keys = subscription.keys;
    for (const bad of [
      { ...keys, auth: "short" },
      { ...keys, p256dh: Buffer.alloc(65, 4).toString("base64url") },
      { ...keys, p256dh: keys.p256dh.slice(0, 40) },
      { p256dh: keys.p256dh },
    ]) {
      expect(() => checkSubscription({ ...subscription, keys: bad })).toThrow(/keys/);
    }
    expect(() => checkSubscription(null)).toThrow(/https/);
  });
});

interface Sent {
  endpoint: string;
  headers: Record<string, string>;
  body: Buffer;
}

async function setup(
  answer: (endpoint: string) => number = () => 201,
  now: () => number = () => 1_000,
) {
  const file = join(await mkdtemp(join(tmpdir(), "push-")), "push.json");
  const sent: Sent[] = [];
  const logged: string[] = [];
  const post = (async (url: string, init: RequestInit) => {
    sent.push({
      endpoint: url,
      headers: init.headers as Record<string, string>,
      body: init.body as Buffer,
    });
    const status = answer(url);
    return new Response(status === 201 ? null : "nope", { status });
  }) as unknown as typeof fetch;
  const push = await Push.open({ file, post, now, log: (m) => logged.push(m) });
  return { file, push, sent, logged };
}
const all = { needsYou: true, ready: true, stopped: true };
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const task = (status: TaskView["status"], extra: Partial<TaskView> = {}): TaskView => ({
  id: "t1",
  ask: "Why does the build fail?\nMore detail",
  status,
  doer: "anthropic",
  reviewer: "openai",
  verdicts: [],
  usage: { inputTokens: 0, outputTokens: 0 },
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});
const item = (id: string, status: QueueItem["status"]): QueueItem =>
  ({ id, project: "/home/mit/shop", ask: "Add dark mode", status }) as QueueItem;

describe("Push", () => {
  it("keeps its key and devices in a file only this account reads", async () => {
    const { file, push } = await setup();
    const b = browser();
    const added = await push.add(b.subscription, "Chrome on Android", all);
    expect(added).toEqual({
      id: expect.any(String),
      name: "Chrome on Android",
      kinds: all,
      addedAt: 1000,
    });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const again = await Push.open({ file });
    expect(again.publicKey).toBe(push.publicKey);
    expect(again.devices()).toEqual([added]);
    // The same browser again only changes what it hears about.
    const quieter = { ...all, ready: false };
    await again.add(b.subscription, "Pixel", quieter);
    expect(again.devices()).toEqual([{ ...added, name: "Pixel", kinds: quieter }]);
    expect(await again.remove(added.id)).toBe(true);
    expect(await again.remove(added.id)).toBe(false);
    expect(again.devices()).toEqual([]);
  });

  it("refuses bad kinds and a file it didn't write", async () => {
    const { file, push } = await setup();
    const b = browser();
    for (const kinds of [
      undefined,
      { needsYou: true },
      { ...all, extra: true },
      { ...all, ready: 1 },
    ]) {
      await expect(push.add(b.subscription, "x", kinds)).rejects.toThrow(/kinds/);
    }
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, '{"v":2}');
    await expect(Push.open({ file })).rejects.toThrow(/isn't a notifications file/);
  });

  it("tells each device what it asked for when a task changes, never on first sight", async () => {
    const { push, sent } = await setup();
    const phone = browser("https://fcm.googleapis.com/fcm/send/phone");
    const mac = browser("https://web.push.apple.com/mac");
    await push.add(phone.subscription, "Phone", all);
    await push.add(mac.subscription, "Mac", { needsYou: true, ready: false, stopped: false });
    const read = (to: ReturnType<typeof browser>) =>
      sent.filter((s) => s.endpoint === to.subscription.endpoint).map((s) => to.decrypt(s.body));

    // Seen for the first time, as after a restart: nothing is sent.
    push.observe({ kind: "task", task: task("needs_you", { project: "/home/mit/shop" }) });
    push.observe({ kind: "queue", queue: { items: [item("q1", "ready")] } });
    await settle();
    expect(sent).toEqual([]);

    push.observe({ kind: "task", task: task("working", { project: "/home/mit/shop" }) });
    push.observe({ kind: "task", task: task("needs_you", { project: "/home/mit/shop" }) });
    push.observe({ kind: "task", task: task("needs_you", { project: "/home/mit/shop" }) });
    push.observe({
      kind: "queue",
      queue: { items: [item("q1", "editing"), item("q2", "queued")] },
    });
    push.observe({ kind: "queue", queue: { items: [item("q1", "ready"), item("q2", "blocked")] } });
    push.observe({ kind: "queue", queue: { items: [item("q1", "merged"), item("q2", "parked")] } });
    await settle();
    const shopChat = "/#/p/%2Fhome%2Fmit%2Fshop/tasks/a/t1";
    const shopTask = (id: string) => `/#/p/%2Fhome%2Fmit%2Fshop/tasks/${id}`;
    expect(read(phone)).toEqual([
      {
        title: "shop · Waiting for your OK",
        body: "Why does the build fail?",
        tag: "t1",
        url: shopChat,
      },
      { title: "shop · Ready to merge", body: "Add dark mode", tag: "q1", url: shopTask("q1") },
      {
        title: "shop · Task waiting for you",
        body: "Add dark mode",
        tag: "q2",
        url: shopTask("q2"),
      },
      { title: "shop · Task stopped", body: "Add dark mode", tag: "q2", url: shopTask("q2") },
    ]);
    expect(read(mac).map((m) => m.title)).toEqual([
      "shop · Waiting for your OK",
      "shop · Task waiting for you",
    ]);
    const first = sent[0];
    expect(first?.headers).toMatchObject({
      "content-encoding": "aes128gcm",
      ttl: "43200",
      urgency: "high",
      authorization: expect.stringMatching(/^vapid t=.+, k=/),
    });
    expect(
      sent
        .filter((s) => s.endpoint === phone.subscription.endpoint)
        .find((s) => phone.decrypt(s.body).title.endsWith("Ready to merge"))?.headers.urgency,
    ).toBe("normal");
  });

  it("says when a chat is answered or couldn't be, and where to open it", async () => {
    const { push, sent } = await setup();
    const phone = browser();
    await push.add(phone.subscription, "Phone", all);
    const steps: Array<[TaskView["status"], Partial<TaskView>]> = [
      ["working", {}],
      ["done", {}],
      ["working", { id: "t2", origin: "brief", ask: "Morning brief" }],
      ["failed", { id: "t2", origin: "brief", ask: "Morning brief" }],
      ["working", { id: "t3" }],
      ["disputed", { id: "t3" }],
      ["working", { id: "t4" }],
      ["cancelled", { id: "t4" }],
    ];
    for (const [status, extra] of steps) push.observe({ kind: "task", task: task(status, extra) });
    await settle();
    expect(sent.map((s) => phone.decrypt(s.body))).toEqual([
      { title: "Answer ready", body: "Why does the build fail?", tag: "t1", url: "/#/chats/t1" },
      {
        title: "Morning brief couldn't finish",
        body: "Morning brief",
        tag: "t2",
        url: "/#/chats/t2",
      },
      {
        title: "Answer ready, the AIs disagree on part",
        body: "Why does the build fail?",
        tag: "t3",
        url: "/#/chats/t3",
      },
    ]);
  });

  it("forgets a device its push service says is gone, and keeps the reason another failed", async () => {
    const gone = "https://fcm.googleapis.com/fcm/send/gone";
    const { push, logged } = await setup((endpoint) => (endpoint === gone ? 410 : 500));
    const a = await push.add(browser(gone).subscription, "Old phone", all);
    const b = await push.add(browser().subscription, "Mac", all);
    push.observe({ kind: "queue", queue: { items: [item("q1", "editing")] } });
    push.observe({ kind: "queue", queue: { items: [item("q1", "ready")] } });
    await settle();
    expect(push.devices()).toEqual([{ ...b, lastError: "The push service answered 500: nope" }]);
    expect(logged).toEqual(["notification to Mac not sent: The push service answered 500: nope"]);
    await expect(push.test(b.id)).rejects.toThrow("The push service answered 500: nope");
    await expect(push.test(a.id)).rejects.toThrow(/no longer gets notifications/);
  });

  it("sends a test that says notifications work, and clears an old error", async () => {
    let status = 500;
    const { push, sent } = await setup(() => status);
    const phone = browser();
    const device = await push.add(phone.subscription, "Phone", all);
    await expect(push.test(device.id)).rejects.toThrow(/500/);
    status = 201;
    expect(await push.test(device.id)).toEqual(device);
    expect(phone.decrypt(sent.at(-1)?.body ?? Buffer.alloc(0))).toMatchObject({
      title: "Notifications work",
      url: "/#/settings",
    });
  });

  it("keeps at most 20 devices, dropping the oldest", async () => {
    const { push } = await setup();
    for (let i = 0; i < 22; i++) {
      await push.add(
        browser(`https://fcm.googleapis.com/fcm/send/${i}`).subscription,
        `D${i}`,
        all,
      );
    }
    expect(push.devices().map((d) => d.name)).toEqual(
      Array.from({ length: 20 }, (_, i) => `D${i + 2}`),
    );
  });

  it("holds a finished task's notice while the person is at Crosswise, and drops it once opened", async () => {
    vi.useFakeTimers();
    try {
      const { push, sent } = await setup(undefined, () => Date.now());
      const phone = browser();
      await push.add(phone.subscription, "Phone", all);
      const titles = () =>
        sent.map((s) => `${phone.decrypt(s.body).tag} ${phone.decrypt(s.body).title}`);
      const items = new Map<string, QueueItem["status"]>();
      const move = (id: string, status: QueueItem["status"]) => {
        items.set(id, status);
        push.observe({ kind: "queue", queue: { items: [...items].map(([i, st]) => item(i, st)) } });
      };
      for (const id of ["q1", "q2", "q3", "q4", "q5"]) move(id, "editing");
      const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

      push.present();
      move("q1", "ready");
      move("q2", "ready");
      await wait(30_000);
      push.present("q2"); // They opened q2: its notice is dropped.
      push.present("q3");
      move("q3", "ready"); // Ready while they look at it: never told.
      move("q4", "blocked"); // Needing them is told at once.
      await wait(10);
      expect(titles()).toEqual(["q4 shop · Task waiting for you"]);
      await wait(HOLD_MS);
      // Still here, looking elsewhere, so q1's wait ran out and it's told.
      expect(titles()).toEqual(["q4 shop · Task waiting for you", "q1 shop · Ready to merge"]);

      // Away from Crosswise, a finished task is told at once.
      await wait(60_000);
      move("q5", "ready");
      await wait(10);
      expect(titles().at(-1)).toBe("q5 shop · Ready to merge");
      expect(titles()).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a held notice when the task moves on, and doesn't hold a failure", async () => {
    vi.useFakeTimers();
    try {
      const { push, sent } = await setup(undefined, () => Date.now());
      const phone = browser();
      await push.add(phone.subscription, "Phone", all);
      const at = (status: QueueItem["status"]) =>
        push.observe({ kind: "queue", queue: { items: [item("q1", status)] } });
      at("editing");
      push.present();
      at("ready");
      at("merged"); // Merged from the computer before the wait ran out.
      await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
      expect(sent).toEqual([]);
      push.present();
      at("editing");
      at("parked");
      await vi.advanceTimersByTimeAsync(10);
      expect(sent.map((s) => phone.decrypt(s.body).title)).toEqual(["shop · Task stopped"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
