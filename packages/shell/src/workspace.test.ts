import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool } from "@crosswise/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { workspaceTools } from "./workspace.js";

const top = mkdtempSync(join(tmpdir(), "crosswise-ws-"));
const root = join(top, "task");
let tools: Record<string, Tool>;

beforeAll(async () => {
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(top, "secret.txt"), "password=hunter2\n");
  writeFileSync(join(root, ".gitignore"), "dist/\n.env\n");
  writeFileSync(join(root, ".env"), "API_KEY=sk-live-123\n");
  writeFileSync(join(root, ".env.example"), "API_KEY=\n");
  writeFileSync(join(root, "deploy.pem"), "-----BEGIN PRIVATE KEY----- sk-live-123\n");
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n// TODO fix\n");
  writeFileSync(
    join(root, "README.md"),
    Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n"),
  );
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist", "out.js"), "TODO built\n");
  writeFileSync(join(root, "bin.dat"), Buffer.from([1, 0, 2]));
  symlinkSync(join(top, "secret.txt"), join(root, "link.txt"));
  symlinkSync(top, join(root, "up"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "src/a.ts", ".gitignore", "deploy.pem"], { cwd: root });
  writeFileSync(join(root, "src", "new.ts"), "// TODO new file\n");
  tools = Object.fromEntries((await workspaceTools(root)).map((tool) => [tool.name, tool]));
});
afterAll(() => rmSync(top, { recursive: true }));

const run = async (name: string, input: unknown) => (await tools[name]?.run(input, {})) as string;

describe("workspaceTools", () => {
  it("are read-only, so they run without asking", () => {
    expect(Object.values(tools).every((tool) => tool.readOnly)).toBe(true);
  });

  it("reads a file with line numbers, in parts", async () => {
    expect(await run("read_file", { path: "src/a.ts" })).toBe(
      "src/a.ts, lines 1-2 of 2:\n1\texport const a = 1;\n2\t// TODO fix",
    );
    const part = await run("read_file", { path: "README.md", start_line: 10, line_count: 3 });
    expect(part).toBe(
      "README.md, lines 10-12 of 30, more from line 13:\n10\tline 10\n11\tline 11\n12\tline 12",
    );
  });

  it("refuses paths that lead outside the folder, through .. or a symlink", async () => {
    await expect(run("read_file", { path: "../secret.txt" })).rejects.toThrow(
      "outside the task folder",
    );
    await expect(run("read_file", { path: join(top, "secret.txt") })).rejects.toThrow("outside");
    await expect(run("read_file", { path: "link.txt" })).rejects.toThrow("outside the task folder");
    await expect(run("read_file", { path: "up/secret.txt" })).rejects.toThrow("outside");
    await expect(run("list_files", { path: "up" })).rejects.toThrow("outside");
    await expect(run("search", { pattern: "password", path: "up" })).rejects.toThrow("outside");
    await expect(run("read_file", { path: "nope.ts" })).rejects.toThrow("doesn't exist");
  });

  it("won't read a binary file or a folder", async () => {
    await expect(run("read_file", { path: "bin.dat" })).rejects.toThrow("isn't a text file");
    await expect(run("read_file", { path: "src" })).rejects.toThrow("isn't a file");
  });

  it("lists tracked and new files, not ignored ones, and filters by glob", async () => {
    const all = (await run("list_files", {})).split("\n");
    expect(all).toEqual(
      expect.arrayContaining([".gitignore", "src/a.ts", "src/new.ts", "README.md"]),
    );
    expect(all).not.toContain("dist/out.js");
    expect(await run("list_files", { pattern: "**/*.ts" })).toBe("src/a.ts\nsrc/new.ts");
    expect(await run("list_files", { path: "src", pattern: "**/new.*" })).toBe("src/new.ts");
  });

  it("searches tracked and new files, not ignored ones or anything outside", async () => {
    expect(await run("search", { pattern: "TODO" })).toBe(
      "src/a.ts:2:// TODO fix\nsrc/new.ts:1:// TODO new file",
    );
    expect(await run("search", { pattern: "todo", ignore_case: true, path: "src/a.ts" })).toBe(
      "src/a.ts:2:// TODO fix",
    );
    expect(await run("search", { pattern: "hunter2" })).toBe("No matches.");
    await expect(run("search", { pattern: "(" })).rejects.toThrow("check the pattern");
  });

  it("never reads or searches files that may hold secrets, or git's own folder", async () => {
    for (const file of [".env", "deploy.pem", ".git/config", "./src/../.env"]) {
      await expect(run("read_file", { path: file })).rejects.toThrow("may hold secrets");
    }
    // A tracked key is kept out of searches as well.
    expect(await run("search", { pattern: "sk-live" })).toBe("No matches.");
    expect(await run("read_file", { path: ".env.example" })).toContain("API_KEY=");
  });

  it("checks its input", async () => {
    await expect(run("read_file", { path: "src/a.ts", line_count: 0 })).rejects.toThrow();
    await expect(run("read_file", { path: "src/a.ts", extra: 1 })).rejects.toThrow();
  });
});
