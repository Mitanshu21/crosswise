import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileQueueStore } from "./store.js";
import type { QueueState } from "./types.js";

let top: string;
beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "crosswise-store-"));
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

const state = (n: number): QueueState => ({
  items: [],
  settings: { [`/p${n}`]: { test: "x".repeat(n) } },
  paused: false,
  runTokens: n,
});

describe("fileQueueStore", () => {
  it("keeps the file whole when two stores save to it at once, and leaves no temp files", async () => {
    const file = join(top, "queue.json");
    const a = fileQueueStore(file);
    const b = fileQueueStore(file);
    // A long state and a short one written at the same moment, several times over.
    for (let round = 0; round < 20; round++)
      await Promise.allSettled([a.save(state(500_000)), b.save(state(10))]);
    const saved = JSON.parse(readFileSync(file, "utf8")) as QueueState;
    expect(saved.runTokens).toBeGreaterThan(0);
    expect(await a.load()).toEqual(saved);
    expect(readdirSync(top)).toEqual(["queue.json"]);
  });
});
