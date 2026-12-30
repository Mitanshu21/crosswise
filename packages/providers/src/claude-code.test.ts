import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ClaudeCodeProvider } from "./claude-code.js";
import { ProviderIncompleteError, ProviderRefusalError } from "./errors.js";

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
${body}`,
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
    expect(usage).toEqual({ inputTokens: 10, outputTokens: 7 });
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

  it("answers a step without tools and refuses one with them", async () => {
    const provider = cli('reply({ result: "Hello" });');
    const { turn } = await provider.step({ ...request, tools: [] });
    expect(turn).toMatchObject({ role: "assistant", text: "Hello", toolCalls: [] });
    const tools = [{ name: "t", description: "", inputSchema: {} }];
    await expect(provider.step({ ...request, tools })).rejects.toThrow("can't use Crosswise tools");
  });
});
