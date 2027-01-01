import type { Tool, ToolContext } from "@crosswise/core";
import { z } from "zod";
import { type ProcessInfo, type ProcessManager, stripAnsi } from "./processes.js";

/** Most output handed back to the model per call, so a noisy build can't fill its context. */
const MAX_OUTPUT = 12_000;
/** How long start_process watches a new process before answering, to catch a port or a crash. */
const START_WATCH_MS = 2000;

const command = z.string().trim().min(1).max(4000).describe("The shell command, run with /bin/sh");
const cwd = z
  .string()
  .min(1)
  .optional()
  .describe("The folder to run it in, absolute or relative to the first project folder");
const processId = z
  .string()
  .regex(/^p\d+$/)
  .describe('The process id, like "p3"');

/** Keeps what a terminal would show of each line that redraws itself, like a progress bar. */
const lastDraw = (text: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/\r+$/, "").split("\r").at(-1))
    .join("\n");

function tail(manager: ProcessManager, id: string): string {
  // A little extra, so codes and redraws are taken out before the cut, not split by it.
  const { text, truncated } = manager.output(id, MAX_OUTPUT * 2);
  // The extra may start inside a code or a line, so it starts at the first full line.
  const whole = text.length >= MAX_OUTPUT * 2 ? text.slice(text.indexOf("\n") + 1) : text;
  const clean = lastDraw(stripAnsi(whole)).trimEnd();
  let start = Math.max(0, clean.length - MAX_OUTPUT);
  const code = clean.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start++;
  const cut = truncated || start > 0;
  return `${cut ? "[earlier output left out]\n" : ""}${clean.slice(start) || "(no output)"}`;
}

const ended = (info: ProcessInfo) =>
  info.signal ? `was stopped by ${info.signal}` : `exited with code ${info.exitCode}`;

/**
 * Tools to run commands in the person's project folders. Running or starting a command waits
 * for the person's approval; reading output, listing and stopping don't, since they only touch
 * processes Crosswise started.
 */
export function shellTools(manager: ProcessManager): Tool[] {
  const folders = ` Project folders: ${manager.projects.join(", ")}.`;

  function define<S extends z.ZodObject>(
    spec: {
      name: string;
      description: string;
      readOnly: boolean;
      schema: S;
      /** Throws when a well-formed input still can't run. */
      check?: (input: z.infer<S>) => Promise<unknown>;
    },
    run: (input: z.infer<S>, context: ToolContext) => Promise<string>,
  ): Tool {
    const schema = spec.schema.strict();
    const { $schema: _drop, ...inputSchema } = z.toJSONSchema(schema, { io: "input" });
    const parse = (input: unknown): z.infer<S> => {
      const parsed = schema.safeParse(input ?? {});
      if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
      return parsed.data as z.infer<S>;
    };
    return {
      name: spec.name,
      description: spec.description,
      inputSchema,
      readOnly: spec.readOnly,
      async check(input) {
        try {
          await spec.check?.(parse(input));
          return undefined;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
      run: (input, context) => run(parse(input), context),
    };
  }

  // Checked before asking, so no one approves a command its folder rules out, and again on running.
  const inProject = ({ cwd }: { cwd?: string | undefined }) => manager.resolveCwd(cwd);

  return [
    define(
      {
        name: "run_command",
        description: `Runs a shell command to completion and returns its exit code and output, such as tests or a build. The person approves each command.${folders} For servers that keep running, use start_process.`,
        readOnly: false,
        schema: z.object({
          command,
          cwd,
          timeout_seconds: z
            .number()
            .int()
            .min(1)
            .max(900)
            .default(120)
            .describe("Stops the command after this long"),
        }),
        check: inProject,
      },
      async ({ command, cwd, timeout_seconds }, { signal, taskId }) => {
        const folder = await manager.resolveCwd(cwd);
        const started = manager.start(command, folder, taskId);
        let info: ProcessInfo;
        try {
          info = await manager.wait(started.id, timeout_seconds * 1000, signal);
        } finally {
          if (manager.get(started.id)?.status === "running") await manager.stop(started.id);
        }
        const outcome =
          info.status === "running" ? `was stopped after ${timeout_seconds} s` : ended(info);
        return `The command ${outcome}, in ${folder}.\n${tail(manager, started.id)}`;
      },
    ),
    define(
      {
        name: "start_process",
        description: `Starts a command that keeps running, such as a dev server, and returns its id and first output. The person approves each command.${folders}`,
        readOnly: false,
        schema: z.object({ command, cwd }),
        check: inProject,
      },
      async ({ command, cwd }, { signal, taskId }) => {
        const folder = await manager.resolveCwd(cwd);
        const started = manager.start(command, folder, taskId);
        const info = await manager.wait(started.id, START_WATCH_MS, signal);
        const state = info.status === "running" ? "is running" : ended(info);
        const ports = info.ports.length
          ? ` It serves on port ${info.ports.join(", ")}, which the person can see in Preview.`
          : "";
        return `Process ${started.id} ${state}, in ${folder}.${ports}\n${tail(manager, started.id)}`;
      },
    ),
    define(
      {
        name: "process_output",
        description: "Returns the newest output of a process Crosswise started.",
        readOnly: true,
        schema: z.object({ id: processId }),
      },
      async ({ id }) => {
        const info = manager.get(id);
        if (!info) throw new Error(`No process ${id}`);
        const state = info.status === "running" ? "is running" : ended(info);
        return `Process ${id} ${state}.\n${tail(manager, id)}`;
      },
    ),
    define(
      {
        name: "list_processes",
        description: "Lists the processes Crosswise started, running ones first.",
        readOnly: true,
        schema: z.object({}),
      },
      async () => {
        const all = manager
          .list()
          .sort((a, b) => Number(b.status === "running") - Number(a.status === "running"));
        if (all.length === 0) return "No processes.";
        return all
          .map(
            (p) =>
              `${p.id} ${p.status === "running" ? "running" : ended(p)}: ${p.command} (in ${p.cwd})`,
          )
          .join("\n");
      },
    ),
    define(
      {
        name: "stop_process",
        description: "Stops a process Crosswise started, and everything it started.",
        // Runs without asking: it can only end a process that was approved to start.
        readOnly: true,
        schema: z.object({ id: processId }),
      },
      async ({ id }) => {
        const info = await manager.stop(id);
        return `Process ${id} ${ended(info)}.`;
      },
    ),
  ];
}
