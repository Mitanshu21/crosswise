import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { QueueState } from "./types.js";

export interface QueueStore {
  load(): Promise<QueueState | undefined>;
  save(state: QueueState): Promise<void>;
}

/**
 * Keeps the queue in one JSON file. Each save writes a new file and renames it into place, so a
 * crash leaves the old queue or the new one, never half of one. Saves run one at a time, and a
 * burst of them writes only the latest state.
 */
export function fileQueueStore(path: string): QueueStore {
  let latest: QueueState | undefined;
  let chain: Promise<void> = Promise.resolve();

  const write = async () => {
    if (!latest) return;
    const state = latest;
    latest = undefined;
    // A name of its own for each write, so no other writer of this file can write into it.
    const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => {});
      // Kept for the next save, unless a newer state is already waiting.
      latest ??= state;
      throw error;
    }
  };

  return {
    async load() {
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      return JSON.parse(text) as QueueState;
    },
    save(state) {
      latest = structuredClone(state);
      const step = chain.then(write);
      chain = step.catch(() => {});
      return step;
    },
  };
}
