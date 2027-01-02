import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ClaudeCodeProvider } from "./claude-code.js";
import { CodexProvider } from "./codex.js";
import { ProviderIncompleteError } from "./errors.js";
import { MCP_CALL } from "./testing.js";

const dir = mkdtempSync(join(tmpdir(), "crosswise-codex-"));
afterAll(() => rmSync(dir, { recursive: true }));

let count = 0;
/** A stand-in for the CLI; `body` runs with `input`, `args`, `say` and `done` in scope. */
const HELP = "  --json\n      --no-subagents\n          Never start sub-agents";
function script(body: string, help = HELP): string {
  const command = join(dir, `codex-${count++}`);
  writeFileSync(
    command,
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args.at(-1) === "--help") {
  console.log(${JSON.stringify(help)});
  process.exit();
}
const input = require("node:fs").readFileSync(0, "utf8");
const emit = (event) => console.log(JSON.stringify(event));
const say = (text) => emit({ type: "item.completed", item: { type: "agent_message", text } });
const done = () => emit({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 7 } });
emit({ type: "turn.started" });
${MCP_CALL}
(async () => {
${body}
})();`,
  );
  chmodSync(command, 0o755);
  return command;
}
const cli = (body: string, help?: string) => new CodexProvider({ command: script(body, help) });

const request = {
  system: 'Be "brief".\nAlways.',
  messages: [{ role: "user" as const, content: "Hi" }],
  maxTokens: 100,
};

describe("CodexProvider", () => {
  it("sends the prompt on stdin with commands off and no API keys", async () => {
    vi.stubEnv("OPENAI_API_KEY", "secret");
    const provider = cli("say(JSON.stringify({ args, input, env: process.env })); done();");
    const { text, usage } = await provider.complete(request).finally(() => vi.unstubAllEnvs());
    const { args, input, env } = JSON.parse(text);
    expect(input).toBe("Hi");
    expect(args).toContain('instructions="Be \\"brief\\".\\nAlways."');
    expect(args[args.indexOf("shell_tool") - 1]).toBe("--disable");
    expect(args[args.indexOf("-s") + 1]).toBe("read-only");
    expect(JSON.stringify(env)).not.toContain("secret");
    // One count for the whole run, so it's never taken as one long request.
    expect(usage).toEqual({
      inputTokens: 10,
      outputTokens: 7,
      cachedInputTokens: 4,
      cacheWriteTokens: 0,
      manyRequests: true,
    });
  });

  it("finds Codex inside the ChatGPT app when it isn't on the PATH, and says when it's nowhere", async () => {
    const inApp = script('say("from the app"); done();');
    vi.stubEnv("PATH", join(dir, "empty"));
    try {
      const provider = new CodexProvider({ alsoAt: [join(dir, "gone"), inApp] });
      expect(provider.program).toBe(inApp);
      expect((await provider.complete(request)).text).toBe("from the app");
      const none = new CodexProvider({ alsoAt: [] });
      expect(none.program).toBeUndefined();
      await expect(none.complete(request)).rejects.toThrow(
        "codex failed: command not found. Install codex and sign in, or start Crosswise with its folder on the PATH",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("counts as running on the person's plan, with ChatGPT's and Claude's CLIs alike", () => {
    // Neither CLI is given an API key, so what they use comes out of the signed-in plan.
    expect(new CodexProvider().plan).toBe(true);
    expect(new ClaudeCodeProvider().plan).toBe(true);
  });

  it("answers with the last message, not the progress notes", async () => {
    const { text } = await cli('say("Looking"); say("Hello"); done();').complete(request);
    expect(text).toBe("Hello");
  });

  it("reports a failed turn, an empty one and a crash", async () => {
    const failed = cli(
      'emit({ type: "turn.failed", error: { message: "limit reached" } }); process.exitCode = 1;',
    );
    await expect(failed.complete(request)).rejects.toThrow(ProviderIncompleteError);
    await expect(failed.complete(request)).rejects.toThrow("limit reached");
    await expect(cli("done();").complete(request)).rejects.toThrow("no text");
    await expect(cli('say("Hello");').complete(request)).rejects.toThrow("no token usage");
    const crash = cli('console.log("oops"); console.error("boom"); process.exitCode = 1;');
    await expect(crash.complete(request)).rejects.toThrow("failed: boom");
  });

  it("gives Codex Crosswise's tools, approved by Crosswise, and runs its calls through callTool", async () => {
    const provider = cli(`
const setting = (key) => {
  const arg = args.find((a) => a.startsWith("mcp_servers.crosswise." + key + "="));
  return arg && JSON.parse(arg.slice(arg.indexOf("=") + 1));
};
const out = await mcpCall(setting("url"), process.env[setting("bearer_token_env_var")], "send", {});
say(JSON.stringify({ out, args })); done();`);
    const callTool = vi.fn(async () => ({ callId: "c", content: "declined", isError: true }));
    const tools = [{ name: "send", description: "Sends", inputSchema: {} }];
    const { turn } = await provider.step({ ...request, tools, callTool });
    const { out, args } = JSON.parse(turn.text);
    expect(out).toBe("error: declined");
    const settings = args.filter((a: string) => a.startsWith("mcp_servers.crosswise."));
    expect(settings).toEqual(
      expect.arrayContaining([
        'mcp_servers.crosswise.default_tools_approval_mode="approve"',
        'mcp_servers.crosswise.enabled_tools=["send"]',
        "mcp_servers.crosswise.required=true",
        "mcp_servers.crosswise.tool_timeout_sec=3600",
      ]),
    );
    expect(args.join(" ")).not.toMatch(/Bearer|token=/);
    expect(args.at(-1)).toBe("-");
  });

  describe("code", () => {
    const folder = mkdtempSync(join(dir, "task-"));
    const code = {
      cwd: folder,
      system: "Edit carefully.",
      prompt: "Fix the bug",
      tools: [],
      callTool: async () => ({ callId: "c", content: "", isError: false }),
      maxTurns: 40,
      timeoutMs: 60_000,
    };

    it("runs in the task folder with its patch tool, no shell, writes held to the folder", async () => {
      const provider = cli("say(JSON.stringify({ args, input, cwd: process.cwd() })); done();");
      const { text, usage, refused } = await provider.code(code);
      const { args, input, cwd } = JSON.parse(text);
      expect(cwd).toBe(realpathSync(folder));
      expect(input).toBe("Fix the bug");
      expect(args[args.indexOf("-s") + 1]).toBe("workspace-write");
      expect(args[args.indexOf("-C") + 1]).toBe(folder);
      expect(args).toContain("--no-subagents");
      const off = args.flatMap((arg: string, i: number) =>
        args[i - 1] === "--disable" ? [arg] : [],
      );
      expect(off).toEqual(expect.arrayContaining(["shell_tool", "unified_exec", "browser_use"]));
      expect(args).toContain('approval_policy="never"');
      expect(args).toContain('instructions="Edit carefully."');
      expect(args.join(" ")).not.toMatch(/danger-full-access|dangerously|--full-auto/);
      // One count for the whole run, so it's never taken as one long request.
      expect(usage).toEqual({
        inputTokens: 10,
        outputTokens: 7,
        cachedInputTokens: 4,
        cacheWriteTokens: 0,
        manyRequests: true,
      });
      expect(refused).toEqual([]);
    });

    it("leaves out an option this Codex doesn't have, with sub-agents still off", async () => {
      const body = `
if (args.includes("--no-subagents")) {
  console.error("error: unexpected argument '--no-subagents' found");
  process.exit(2);
}
say(JSON.stringify(args)); done();`;
      for (const help of ["  --json\n  --no-subagents-log <FILE>", ""]) {
        const args: string[] = JSON.parse((await cli(body, help).code(code)).text);
        expect(args[args.indexOf("multi_agent") - 1]).toBe("--disable");
      }
    });

    it("offers Crosswise's tools through the bridge", async () => {
      const provider = cli(`
const url = JSON.parse(args.find((a) => a.startsWith("mcp_servers.crosswise.url=")).slice(26));
const out = await mcpCall(url, process.env.CROSSWISE_MCP_TOKEN, "read_file", { path: "a.ts" });
say(out); done();`);
      const callTool = vi.fn(async () => ({ callId: "c", content: "text", isError: false }));
      const tools = [{ name: "read_file", description: "Reads", inputSchema: {} }];
      const { text } = await provider.code({ ...code, tools, callTool });
      expect(text).toBe("ok: text");
      expect(callTool).toHaveBeenCalledWith(
        { name: "read_file", input: { path: "a.ts" } },
        expect.any(AbortSignal),
      );
    });
  });
});
