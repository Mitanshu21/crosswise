import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface PhoneAccessOptions {
  /** Where `pnpm start` reads what to do on the next start. */
  restartFile: string;
  /** Where `pnpm start` keeps the access token for devices. */
  tokenFile: string;
  /** True when Crosswise already asks for a token, so the browser holds one. */
  hasToken: boolean;
  /** Why the last try to turn phone access on failed, as `pnpm start` passed it on. */
  error?: string;
}

export interface PhoneAccess {
  /** Why turning it on last failed, and a free port to try when the one asked for was taken. */
  problem?: { message: string; port?: number };
  /**
   * Asks `pnpm start` to turn phone access on or off when Crosswise restarts. Turning it on
   * makes the access token first, so this browser can keep it: after the restart, every
   * request needs it.
   */
  request(on: boolean, port?: number): { token?: string };
}

function writePrivate(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
}

function parseProblem(text: string | undefined): PhoneAccess["problem"] {
  if (!text) return undefined;
  try {
    const value = JSON.parse(text) as { message?: unknown; port?: unknown };
    if (typeof value.message !== "string") return undefined;
    return {
      message: value.message,
      ...(Number.isInteger(value.port) ? { port: value.port as number } : {}),
    };
  } catch {
    return undefined;
  }
}

export function phoneAccess(options: PhoneAccessOptions): PhoneAccess {
  const problem = parseProblem(options.error);
  return {
    ...(problem ? { problem } : {}),
    request(on, port) {
      let token: string | undefined;
      if (on && !options.hasToken) {
        // The same token `pnpm start` would make, kept where it reads it.
        try {
          token = readFileSync(options.tokenFile, "utf8").trim() || undefined;
        } catch {}
        if (!token) {
          token = randomBytes(24).toString("hex");
          writePrivate(options.tokenFile, `${token}\n`);
        }
      }
      writePrivate(
        options.restartFile,
        `${JSON.stringify({ phone: on, ...(on && port ? { port } : {}) })}\n`,
      );
      return token ? { token } : {};
    },
  };
}
