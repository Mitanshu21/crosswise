import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CodexProvider } from "./codex.js";
import { ProviderIncompleteError } from "./errors.js";
import { MCP_CALL } from "./testing.js";

const dir = mkdtempSync(join(tmpdir(), "crosswise-codex-"));
afterAll(() => rmSync(dir, { recursive: true }));

let count = 0;
/** A stand-in for the CLI; `body` runs with `input`, `args`, `say` and `done` in scope. */
function cli(body: string) {
  const command = join(dir, `codex-${count++}`);
  writeFileSync(
    command,
    `#!${process.execPath}
const args = process.argv.slice(2);
const input = require("node:fs").readFileSync(0, "utf8");
const emit = (event) => console.log(JSON.stringify(event));
const say = (text) => emit({ type: "item.completed", item: { type: "agent_message", text } });
const done = () => emit({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 7 } });
emit({ type: "turn.started" });
${MCP_CALL}
(async () => {
${body}
})();`,
  );
  chmodSync(command, 0o755);
  return new CodexProvider({ command });
}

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
    expect(usage).toEqual({ inputTokens: 10, outputTokens: 7 });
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
});
