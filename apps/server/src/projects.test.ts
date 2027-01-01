import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRules, fileRuleStore, ProcessManager } from "@crosswise/shell";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Projects, type ProjectsOptions } from "./projects.js";
import type { QueueService } from "./queue/service.js";

let top: string;
let home: string;
let managers: ProcessManager[] = [];

const repo = (...path: string[]) => {
  const folder = join(home, ...path);
  mkdirSync(folder, { recursive: true });
  execFileSync("git", ["init", "-q", folder]);
  return folder;
};

beforeEach(async () => {
  top = await realpath(await mkdtemp(join(tmpdir(), "crosswise-projects-")));
  home = join(top, "home");
  mkdirSync(home);
});

afterEach(async () => {
  await Promise.all(managers.map((m) => m.stopAll()));
  managers = [];
  await rm(top, { recursive: true, force: true });
});

async function setup(options: Partial<ProjectsOptions> = {}) {
  const processes = options.processes ?? (await ProcessManager.create({ projects: [] }));
  managers.push(processes);
  const rules = new CommandRules(fileRuleStore(join(top, "rules.json")));
  await rules.load();
  const queue = { addProject: vi.fn(), removeProject: vi.fn() };
  const onChange = vi.fn();
  const projects = await Projects.open({
    processes,
    rules,
    queue: queue as unknown as QueueService,
    startup: processes.projects,
    file: join(top, "projects.json"),
    home,
    canAdd: true,
    reserved: [join(home, ".crosswise")],
    onChange,
    now: () => 1000,
    ...options,
  });
  return { projects, processes, rules, queue, onChange };
}

describe("Projects", () => {
  it("adds a git project's top folder, saves it, and hands it to commands and the queue", async () => {
    const app = repo("code", "app");
    const { projects, processes, queue, onChange } = await setup();
    const added = await projects.add("~/code/app");
    expect(added).toEqual({ folder: app, name: "app", source: "app", addedAt: 1000 });
    expect(processes.projects).toEqual([app]);
    expect(queue.addProject).toHaveBeenCalledWith(app);
    expect(onChange).toHaveBeenCalledWith([added]);
    const file = join(top, "projects.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      v: 1,
      projects: [{ folder: app, addedAt: 1000 }],
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await expect(projects.add(app)).rejects.toThrow("app is already a project");
  });

  it("refuses folders that agents should never work in", async () => {
    const app = repo("code", "app");
    mkdirSync(join(home, "plain"));
    repo(".config", "tool");
    repo(".crosswise", "worktrees", "x");
    mkdirSync(join(top, "outside"));
    execFileSync("git", ["init", "-q", join(top, "outside")]);
    symlinkSync(join(top, "outside"), join(home, "link"));
    mkdirSync(join(app, "src"));
    const { projects } = await setup();
    const refused = async (input: string, message: string | RegExp) =>
      expect(projects.add(input)).rejects.toThrow(message);
    await refused("code/app", /full path/);
    await refused("", /full path/);
    await refused("~/nope", "There's no folder at");
    await refused("~", "inside your home folder");
    await refused(join(top, "outside"), "inside your home folder");
    await refused("~/link", "inside your home folder");
    await refused("~/.config/tool", "Hidden folders");
    await refused("~/plain", "plain isn't a git project");
    await refused("~/code/app/src", `inside the git project ${app}: add that one instead`);
    await projects.add(app);
    repo("code", "app", "vendor", "lib");
    await refused("~/code/app/vendor/lib", /overlaps the project app/);
    expect(projects.list()).toHaveLength(1);
  });

  it("keeps a saved folder that went missing, and lets it be removed", async () => {
    const app = repo("code", "app");
    const gone = repo("code", "gone");
    const first = await setup();
    await first.projects.add(app);
    await first.projects.add(gone);
    rmSync(gone, { recursive: true });
    const again = await setup();
    expect(again.projects.list()).toEqual([
      { folder: app, name: "app", source: "app", addedAt: 1000 },
      { folder: gone, name: "gone", source: "app", addedAt: 1000, missing: true },
    ]);
    expect(again.processes.projects).toEqual([app]);
    expect(again.queue.addProject).toHaveBeenCalledTimes(1);
    await again.projects.remove(gone);
    expect(again.projects.list().map((p) => p.name)).toEqual(["app"]);
    expect(again.queue.removeProject).not.toHaveBeenCalled();
  });

  it("removes an idle project with its allowed commands, and keeps startup ones", async () => {
    const app = repo("code", "app");
    const other = repo("code", "other");
    const startup = await ProcessManager.create({ projects: [other] });
    const { projects, processes, rules, queue } = await setup({ processes: startup });
    await projects.add(app);
    const mine = await rules.add("run_command", app, "git status");
    const kept = await rules.add("run_command", other, "git status");
    const running = processes.start("sleep 30", app);
    await expect(projects.remove(app)).rejects.toThrow(/Stop the 1 running/);
    expect(queue.addProject).toHaveBeenLastCalledWith(app);
    await processes.stop(running.id);
    await projects.remove(app);
    expect(processes.projects).toEqual([other]);
    expect(rules.list().map((r) => r.id)).toEqual([kept.id]);
    expect(rules.list().some((r) => r.id === mine.id)).toBe(false);
    await expect(projects.remove(other)).rejects.toThrow("CROSSWISE_PROJECTS");
    await expect(projects.remove(join(home, "code", "x"))).rejects.toThrow("No such project");
  });

  it("says why when the queue still holds a project's tasks", async () => {
    const app = repo("code", "app");
    const { projects, queue, processes } = await setup();
    await projects.add(app);
    queue.removeProject.mockImplementation(() => {
      throw new Error("Merge or discard its task in the queue first");
    });
    await expect(projects.remove(app)).rejects.toThrow("Merge or discard");
    expect(processes.projects).toEqual([app]);
    expect(projects.list()).toHaveLength(1);
  });

  it("finds git projects to pick from, skipping hidden, added and deep ones", async () => {
    const app = repo("code", "app");
    const site = repo("Projects", "site");
    repo("code", "a", "b", "c", "too-deep");
    repo(".hidden", "secret");
    repo("code", "node_modules", "pkg");
    repo("code", "app", "packages", "inner");
    const { projects } = await setup();
    expect(await projects.candidates()).toEqual([app, site]);
    await projects.add(app);
    expect(await projects.candidates()).toEqual([site]);
  });

  it("reads every project's git status, sharing a read already under way", async () => {
    const folders = ["a", "b", "c", "d", "e", "f"].map((name) => repo("code", name));
    const { projects } = await setup();
    for (const folder of folders) await projects.add(folder);
    const first = projects.git();
    expect(projects.git()).toBe(first);
    const status = await first;
    expect(status.map((s) => s.folder)).toEqual(folders);
    expect(status.every((s) => s.uncommitted === 0 && s.origin === false)).toBe(true);
    // Once done, the next call reads git again.
    expect(projects.git()).not.toBe(first);
  });

  it("refuses git work on a folder that isn't a project, or isn't there", async () => {
    const app = repo("code", "app");
    const { projects } = await setup();
    await expect(projects.changes(app)).rejects.toMatchObject({ status: 404 });
    await projects.add(app);
    expect(await projects.changes(app)).toEqual({ files: [], more: false });
    rmSync(app, { recursive: true });
    const reopened = await setup({ processes: await ProcessManager.create({ projects: [] }) });
    await expect(reopened.projects.changes(app)).rejects.toMatchObject({ status: 409 });
    await expect(reopened.projects.push(app)).rejects.toMatchObject({ status: 409 });
  });

  it("can be kept to the startup folders", async () => {
    repo("code", "app");
    const { projects } = await setup({ canAdd: false });
    expect(projects.canAdd).toBe(false);
    await expect(projects.add("~/code/app")).rejects.toThrow("Adding projects in the app is off");
  });
});
