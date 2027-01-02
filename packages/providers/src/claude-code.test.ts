import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ClaudeCodeProvider } from "./claude-code.js";
import { ProviderIncompleteError, ProviderRefusalError } from "./errors.js";
import { MCP_CALL } from "./testing.js";

const dir = mkdtempSync(join(tmpdir(), "crosswise-cli-"));
afterAll(() => rmSync(dir, { recursive: true }));

let count = 0;
/** A stand-in for the CLI; `body` runs with `input`, `args` and `reply` in scope. */
function cli(body: string) {
  const command = join(dir, `claude-${count++}`);
  writeFileSync(
    command,
    `#!${process.execPath}
const args = process.argv.slice(2);
const input = require("node:fs").readFileSync(0, "utf8");
const reply = (fields) => console.log(JSON.stringify({ is_error: false, stop_reason: "end_turn",
  usage: { input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 5, output_tokens: 7 },
  ...fields }));
${MCP_CALL}
(async () => {
${body}
})();`,
  );
  chmodSync(command, 0o755);
  return new ClaudeCodeProvider({ command });
}

const request = {
  system: "Be brief.",
  messages: [{ role: "user" as const, content: "Hi" }],
  maxTokens: 100,
};

describe("ClaudeCodeProvider", () => {
  it("sends the prompt on stdin with tools off and no API keys", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "secret");
    vi.stubEnv("OPENAI_API_KEY", "secret");
    const provider = cli("reply({ result: JSON.stringify({ args, input, env: process.env }) });");
    const { text, usage } = await provider.complete(request).finally(() => vi.unstubAllEnvs());
    const { args, input, env } = JSON.parse(text);
    expect(input).toBe("Hi");
    expect(args[args.indexOf("--system-prompt") + 1]).toBe("Be brief.");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).toContain("--safe-mode");
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("100");
    expect(JSON.stringify(env)).not.toContain("secret");
    expect(usage).toEqual({
      inputTokens: 10,
      outputTokens: 7,
      cachedInputTokens: 5,
      cacheWriteTokens: 3,
      manyRequests: true,
    });
  });

  it("keeps the whole conversation when there is more than one message", async () => {
    const { text } = await cli("reply({ result: input });").complete({
      ...request,
      messages: [
        ...request.messages,
        { role: "assistant", content: "Hello" },
        { role: "user", content: "Again" },
      ],
    });
    expect(text).toBe("[user]\nHi\n\n[assistant]\nHello\n\n[user]\nAgain");
  });

  it("reports the CLI's own error, a refusal and a crash", async () => {
    const limit = cli('reply({ is_error: true, result: "limit reached" }); process.exitCode = 1;');
    await expect(limit.complete(request)).rejects.toThrow(ProviderIncompleteError);
    await expect(limit.complete(request)).rejects.toThrow("limit reached");
    const refusal = cli('reply({ stop_reason: "refusal", result: "no" });');
    await expect(refusal.complete(request)).rejects.toThrow(ProviderRefusalError);
    const crash = cli('console.error("boom"); process.exitCode = 1;');
    await expect(crash.complete(request)).rejects.toThrow("failed: boom");
    const missing = new ClaudeCodeProvider({ command: join(dir, "missing") });
    await expect(missing.complete(request)).rejects.toThrow("command not found");
  });

  it("stops the process when the task is cancelled", async () => {
    const controller = new AbortController();
    const run = cli("setTimeout(() => {}, 60_000);").complete({
      ...request,
      signal: controller.signal,
    });
    controller.abort(new Error("Cancelled"));
    await expect(run).rejects.toThrow("Cancelled");
  });

  it("answers a step without tools, and needs callTool for one with them", async () => {
    const provider = cli('reply({ result: "Hello" });');
    const { turn } = await provider.step({ ...request, tools: [] });
    expect(turn).toMatchObject({ role: "assistant", text: "Hello", toolCalls: [] });
    const tools = [{ name: "t", description: "", inputSchema: {} }];
    await expect(provider.step({ ...request, tools })).rejects.toThrow("needs callTool");
  });

  it("gives the CLI Crosswise's tools only, and runs its calls through callTool", async () => {
    const provider = cli(`
const config = JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers.crosswise;
const token = config.headers.Authorization.replace("\${CROSSWISE_MCP_TOKEN}", process.env.CROSSWISE_MCP_TOKEN);
const out = await mcpCall(config.url, token.slice(7), "send", { to: "a" });
const leaked = args.join(" ").includes(process.env.CROSSWISE_MCP_TOKEN);
reply({ result: JSON.stringify({ args, out, leaked, timeout: process.env.MCP_TOOL_TIMEOUT,
  idle: process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT }) });`);
    const callTool = vi.fn(async () => ({ callId: "c", content: "sent", isError: false }));
    const tools = [{ name: "send", description: "Sends", inputSchema: {} }];
    const { turn } = await provider.step({ ...request, tools, callTool });
    const { args, out, leaked, timeout, idle } = JSON.parse(turn.text);
    expect(leaked).toBe(false);
    expect(out).toBe("ok: sent");
    expect(callTool).toHaveBeenCalledWith(
      { name: "send", input: { to: "a" } },
      expect.any(AbortSignal),
    );
    expect(turn.toolCalls).toEqual([]);
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(args).not.toContain("--safe-mode");
    expect(args).toContain("--strict-mcp-config");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("mcp__crosswise__send");
    // The token reaches the CLI only through its environment.
    expect(args.join(" ")).toContain(["Bearer $", "{CROSSWISE_MCP_TOKEN}"].join(""));
    expect(timeout).toBe("3600000");
    // A call may wait for approval longer than the CLI's own 5-minute idle limit.
    expect(idle).toBe("0");
  });

  it("says a CLI that ran too long timed out", async () => {
    class Slow extends ClaudeCodeProvider {
      override complete() {
        return this.run({
          args: [],
          messages: request.messages,
          signal: undefined,
          timeoutMs: 100,
          parse: () => ({ text: "", usage: { inputTokens: 0, outputTokens: 0 } }),
        });
      }
    }
    const command = join(dir, `claude-${count++}`);
    writeFileSync(command, `#!${process.execPath}\nsetTimeout(() => {}, 5000);`);
    chmodSync(command, 0o755);
    await expect(new Slow({ command }).complete()).rejects.toThrow("ran too long and was stopped");
  });

  it("closes the bridge when the CLI is done", async () => {
    let url = "";
    const provider = cli(`
const config = JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers.crosswise;
reply({ result: config.url });`);
    const tools = [{ name: "send", description: "Sends", inputSchema: {} }];
    const callTool = async () => ({ callId: "c", content: "", isError: false });
    ({ text: url } = (await provider.step({ ...request, tools, callTool })).turn);
    await expect(fetch(url, { method: "POST" })).rejects.toThrow();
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

    it("runs in the task folder with file tools only, no shell, and edits accepted", async () => {
      const provider = cli(
        "reply({ result: JSON.stringify({ args, input, cwd: process.cwd() }), permission_denials: [" +
          '{ tool_name: "Write", tool_input: { file_path: "/etc/x" } }, { tool_name: "Grep", tool_input: { path: "/home" } }] });',
      );
      const { text, usage, refused } = await provider.code(code);
      const { args, input, cwd } = JSON.parse(text);
      expect(cwd).toBe(realpathSync(folder));
      expect(input).toBe("Fix the bug");
      expect(args[args.indexOf("--tools") + 1]).toBe("Read,Edit,Write,Glob,Grep");
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
      expect(args[args.indexOf("--max-turns") + 1]).toBe("40");
      expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
      expect(args[args.indexOf("--system-prompt") + 1]).toBe("Edit carefully.");
      expect(args).toContain("--strict-mcp-config");
      expect(args).not.toContain("--mcp-config");
      expect(args.join(" ")).not.toMatch(/Bash|bypassPermissions|dangerously/);
      expect(usage).toEqual({
        inputTokens: 10,
        outputTokens: 7,
        cachedInputTokens: 5,
        cacheWriteTokens: 3,
        manyRequests: true,
      });
      expect(refused).toEqual(["Write /etc/x", "Grep /home"]);
    });

    it("offers Crosswise's tools through the bridge", async () => {
      const provider = cli(`
const config = JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers.crosswise;
const token = config.headers.Authorization.replace("\${CROSSWISE_MCP_TOKEN}", process.env.CROSSWISE_MCP_TOKEN);
const out = await mcpCall(config.url, token.slice(7), "run_command", { command: "pnpm test" });
reply({ result: JSON.stringify({ out, allowed: args[args.indexOf("--allowedTools") + 1] }) });`);
      const callTool = vi.fn(async () => ({ callId: "c", content: "passed", isError: false }));
      const tools = [{ name: "run_command", description: "Runs", inputSchema: {} }];
      const { text } = await provider.code({ ...code, tools, callTool });
      expect(JSON.parse(text)).toEqual({
        out: "ok: passed",
        allowed: "mcp__crosswise__run_command",
      });
    });

    it("says when the agent ran out of turns", async () => {
      const provider = cli(
        'reply({ is_error: true, subtype: "error_max_turns", result: null }); process.exitCode = 1;',
      );
      await expect(provider.code(code)).rejects.toThrow("stopped after 40 turns, unfinished");
    });
  });
});
