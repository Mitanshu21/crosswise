import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CodexProvider } from "./codex.js";
import { ProviderIncompleteError } from "./errors.js";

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
${body}`,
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
});
