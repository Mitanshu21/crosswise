import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "@crosswise/core";
import { ScriptedToolProvider } from "@crosswise/core/testing";
import { ClaudeCodeProvider } from "@crosswise/providers";
import { MCP_CALL } from "@crosswise/providers/testing";
import {
  CommandRules,
  commandPolicy,
  fileRuleStore,
  ProcessManager,
  shellTools,
} from "@crosswise/shell";
import { afterEach, describe, expect, it } from "vitest";
import { TaskService } from "./tasks.js";

const pass = JSON.stringify({ verdict: "pass", issues: [], confidence: 0.9 });
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean();
});

const until = async (check: () => boolean) => {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((r) => setTimeout(r, 2));
  if (!check()) throw new Error("condition never met");
};

/** A real command run end to end: the agent asks, the person approves, the output comes back. */
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "crosswise-commands-"));
  const processes = await ProcessManager.create({ projects: [dir] });
  const rules = new CommandRules(fileRuleStore(join(dir, ".rules.json")));
  cleanups.push(async () => {
    await processes.stopAll();
    await rm(dir, { recursive: true, force: true });
  });
  const doer = (calls: number) =>
    new ScriptedToolProvider("anthropic", [
      ...Array.from({ length: calls }, (_, i) => ({
        toolCalls: [{ id: `c${i}`, name: "run_command", input: { command: "pwd -P" } }],
      })),
      { text: "Ran it" },
    ]);
  const service = (calls: number, reviews: string[]) => {
    const anthropic = doer(calls);
    const tasks = new TaskService({
      bus: new EventBus(),
      providers: { anthropic, openai: new ScriptedToolProvider("openai", [], reviews) },
      tools: shellTools(processes),
      policy: commandPolicy(processes, rules),
    });
    return { tasks, anthropic };
  };
  return { dir, processes, rules, service };
}

describe("commands through a task", () => {
  it("runs an approved command and gives the agent its real output", async () => {
    const { dir, service } = await setup();
    const { tasks, anthropic } = service(1, [pass, pass]);
    const task = tasks.create("Say hello", "anthropic");
    await until(() => tasks.approvals().length === 1);
    expect(tasks.approvals()[0]).toMatchObject({ tool: "run_command", standing: { folder: dir } });
    await tasks.answer(tasks.approvals()[0]?.id ?? "", true);
    await tasks.idle();
    expect(tasks.get(task.id)).toMatchObject({ status: "done", result: "Ran it" });
    const toolTurn = anthropic.stepRequests[1]?.messages.at(-1);
    expect(JSON.stringify(toolTurn)).toContain(
      `The command exited with code 0, in ${dir}.\\n${dir}`,
    );
  });

  it("after Always allow, the same command runs without asking", async () => {
    const { rules, service } = await setup();
    const first = service(1, [pass, pass]);
    first.tasks.create("Say hello", "anthropic");
    await until(() => first.tasks.approvals().length === 1);
    await first.tasks.answer(first.tasks.approvals()[0]?.id ?? "", true, true);
    await first.tasks.idle();
    expect(rules.list().map((r) => r.command)).toEqual(["pwd -P"]);

    const second = service(1, [pass]);
    const task = second.tasks.create("Say hello again", "anthropic");
    await second.tasks.idle();
    expect(second.tasks.get(task.id)).toMatchObject({ status: "done", result: "Ran it" });
    expect(JSON.stringify(second.anthropic.stepRequests[1]?.messages.at(-1))).toContain(
      "exited with code 0",
    );
  });

  it("a declined command never runs", async () => {
    const { processes, service } = await setup();
    const { tasks } = service(1, [pass, pass]);
    tasks.create("Say hello", "anthropic");
    await until(() => tasks.approvals().length === 1);
    await tasks.answer(tasks.approvals()[0]?.id ?? "", false);
    await tasks.idle();
    expect(processes.list()).toEqual([]);
  });

  it("runs a command that Claude Code asks for through the bridge, after approval", async () => {
    const { dir, processes, rules } = await setup();
    const command = join(dir, "claude");
    await writeFile(
      command,
      `#!${process.execPath}
const args = process.argv.slice(2);
const reply = (fields) => console.log(JSON.stringify({ is_error: false, stop_reason: "end_turn",
  usage: { input_tokens: 1, output_tokens: 1 }, ...fields }));
${MCP_CALL}
(async () => {
  const config = JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers.crosswise;
  const out = await mcpCall(config.url, process.env.CROSSWISE_MCP_TOKEN, "run_command", { command: "pwd -P" });
  reply({ result: out });
})();`,
    );
    await chmod(command, 0o755);
    const tasks = new TaskService({
      bus: new EventBus(),
      providers: {
        anthropic: new ClaudeCodeProvider({ command }),
        openai: new ScriptedToolProvider("openai", [], [pass, pass]),
      },
      tools: shellTools(processes),
      policy: commandPolicy(processes, rules),
    });
    const task = tasks.create("Where am I?", "anthropic");
    await until(() => tasks.approvals().length === 1);
    expect(tasks.approvals()[0]).toMatchObject({
      tool: "run_command",
      input: { command: "pwd -P" },
    });
    await tasks.answer(tasks.approvals()[0]?.id ?? "", true);
    await tasks.idle();
    expect(tasks.get(task.id)).toMatchObject({
      status: "done",
      result: `ok: The command exited with code 0, in ${dir}.\n${dir}`,
    });
  });
});
