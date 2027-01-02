import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import { buildsOrTests, patternFor, readsOnly } from "./commands.js";
import type { ProcessManager } from "./processes.js";
import { type CommandRules, EVERY_PROJECT, riskOf } from "./rules.js";

/** The tools whose calls run a command the person can allow for good. */
const COMMAND_TOOLS = new Set(["run_command", "start_process"]);

/** What the approval card shows about a standing yes for a command. */
export interface StandingInfo {
  /** The real folder the command would run in. */
  folder: string;
  /** The project that folder is in, where Always allow applies. */
  project?: string;
  /** A pattern such as `pnpm test *` the card can offer to allow instead of the exact command. */
  pattern?: string;
  /** Why it can't be allowed for good, when it can't. */
  risk?: string;
}

/** How a standing yes covers commands: this one or its pattern, in this project or all. */
/**
 * How a project's commands are approved. Ask: the person approves each one. Auto: the reviewer
 * AI approves a command it finds routine and safe, and the person is asked only when it doesn't.
 * Trusted: every command runs without asking. In all three, reads and the project's tests and
 * builds never ask, and a command that always asks (deleting, installing, pushing, the network,
 * another user, places outside the project) still asks.
 */
export type ApprovalMode = "ask" | "auto" | "trusted";

export interface RememberHow {
  pattern?: boolean;
  everywhere?: boolean;
}

/** Ties the approval flow to the person's command rules. */
export interface ApprovalPolicy {
  /** True when a rule the person added already allows this call. */
  preApproved(tool: string, input: unknown): Promise<boolean>;
  /** For a command call, the folder and whether it can be allowed for good. */
  standing(tool: string, input: unknown): Promise<StandingInfo | undefined>;
  /**
   * Allows this command from now on, in the project of `folder`, the one the person saw on the
   * card, or in every project. With `pattern`, the pattern the card offered instead. Throws when
   * it can't be, or when the folder no longer resolves to the same place.
   */
  remember(
    tool: string,
    input: unknown,
    folder: string | undefined,
    how?: RememberHow,
  ): Promise<void>;
}

function commandOf(tool: string, input: unknown): { command: string; cwd?: string } | undefined {
  if (!COMMAND_TOOLS.has(tool)) return undefined;
  const value = input as { command?: unknown; cwd?: unknown } | null;
  if (typeof value?.command !== "string") return undefined;
  return {
    command: value.command.trim(),
    ...(typeof value.cwd === "string" ? { cwd: value.cwd } : {}),
  };
}

/** Files a tool reads from the folder; without one it looks in the folders above instead. */
const PROJECT_FILES: Record<string, readonly string[]> = {
  npm: ["package.json"],
  pnpm: ["package.json"],
  yarn: ["package.json"],
  cargo: ["Cargo.toml"],
  go: ["go.mod"],
  make: ["Makefile", "makefile", "GNUmakefile"],
};

/** Why the folder can't hold a standing yes for this command, or undefined when it can. */
function folderRisk(folder: string, command: string): string | undefined {
  const program = command.split(" ")[0] ?? "";
  const files = PROJECT_FILES[program];
  if (!files || files.some((file) => existsSync(join(folder, file)))) return undefined;
  return `this folder has no ${files[0]}, so ${program} would use one from a folder above it`;
}

export interface CommandPolicyOptions {
  /** The test and setup commands the person set for a project, which run without asking. */
  projectCommands?: (project: string) => readonly string[];
}

/**
 * Which commands run without asking: ones that only read inside the project, the project's own
 * test and build commands and the ones the person set for it, and any the person allowed for
 * good there. Everything else asks.
 */
export function commandPolicy(
  manager: ProcessManager,
  rules: CommandRules,
  options: CommandPolicyOptions = {},
): ApprovalPolicy {
  /** The project a real folder is in: the deepest project folder that holds it. */
  const projectOf = (folder: string) =>
    manager.projects
      .filter((root) => folder === root || folder.startsWith(root + sep))
      .sort((a, b) => b.length - a.length)[0] ?? folder;
  const folderOf = async (cwd: string | undefined) => {
    try {
      return await manager.resolveCwd(cwd);
    } catch {
      return undefined;
    }
  };
  return {
    async preApproved(tool, input) {
      const call = commandOf(tool, input);
      if (!call) return false;
      const folder = await folderOf(call.cwd);
      if (folder === undefined) return false;
      const project = projectOf(folder);
      if (tool === "run_command" && (await readsOnly(call.command, folder).catch(() => false))) {
        return true;
      }
      if (options.projectCommands?.(project).includes(call.command)) return true;
      if (folderRisk(folder, call.command)) return false;
      if (tool === "run_command" && buildsOrTests(call.command)) return true;
      // A rule saved for the folder itself, before rules were kept for the whole project, counts.
      return rules.allows(tool, project, call.command) || rules.allows(tool, folder, call.command);
    },
    async standing(tool, input) {
      const call = commandOf(tool, input);
      if (!call) return undefined;
      const folder = await folderOf(call.cwd);
      if (!folder) return undefined;
      const risk = riskOf(call.command) ?? folderRisk(folder, call.command);
      const pattern = risk ? undefined : patternFor(call.command);
      return {
        folder,
        project: projectOf(folder),
        ...(risk ? { risk } : {}),
        ...(pattern ? { pattern } : {}),
      };
    },
    async remember(tool, input, seen, how = {}) {
      const call = commandOf(tool, input);
      if (!call) throw new Error("Only commands can be allowed for good");
      const folder = await manager.resolveCwd(call.cwd);
      if (folder !== seen) {
        throw new Error(
          `The folder now points to ${folder}, not the one shown; approve it once instead`,
        );
      }
      const risk = folderRisk(folder, call.command);
      if (risk) throw new Error(`This command always asks here, because ${risk}`);
      const where = how.everywhere ? EVERY_PROJECT : projectOf(folder);
      if (how.pattern) {
        const pattern = patternFor(call.command);
        if (!pattern) throw new Error("This command has no pattern to allow; allow it exactly");
        await rules.add(tool, where, pattern, { pattern: true });
        return;
      }
      // For the whole project, as the card says, wherever in it the command runs.
      await rules.add(tool, where, call.command);
    },
  };
}
