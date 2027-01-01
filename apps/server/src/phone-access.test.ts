import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { phoneAccess } from "./phone-access.js";

describe("turning phone access on from the app", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "crosswise-phone-access-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const files = () => ({ restartFile: join(dir, "restart.json"), tokenFile: join(dir, "token") });
  const read = (name: string) => readFileSync(join(dir, name), "utf8");

  it("asks pnpm start for it, and makes the token this browser will need", () => {
    const access = phoneAccess({ ...files(), hasToken: false });
    const { token } = access.request(true, 8444);
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    expect(read("token")).toBe(`${token}\n`);
    expect(statSync(join(dir, "token")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(read("restart.json"))).toEqual({ phone: true, port: 8444 });
    // The token kept is used again, not replaced.
    expect(access.request(true).token).toBe(token);
  });

  it("gives no token when Crosswise already asks for one, or when turning it off", () => {
    expect(phoneAccess({ ...files(), hasToken: true }).request(true)).toEqual({});
    const off = phoneAccess({ ...files(), hasToken: false }).request(false, 8444);
    expect(off).toEqual({});
    expect(JSON.parse(read("restart.json"))).toEqual({ phone: false });
    expect(() => read("token")).toThrow();
  });

  it("reads why turning it on failed, and ignores what it can't read", () => {
    writeFileSync(join(dir, "x"), "");
    const problem = (error: string) => phoneAccess({ ...files(), hasToken: false, error }).problem;
    expect(problem(JSON.stringify({ message: "Taken", port: 444 }))).toEqual({
      message: "Taken",
      port: 444,
    });
    expect(problem(JSON.stringify({ message: "No Tailscale" }))).toEqual({
      message: "No Tailscale",
    });
    expect(problem("not json")).toBeUndefined();
    expect(problem(JSON.stringify({ port: 1 }))).toBeUndefined();
  });
});
