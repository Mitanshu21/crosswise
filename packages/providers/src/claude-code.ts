import type { Completion, CompletionRequest } from "@crosswise/core";
import {
  BRIDGE_NAME,
  BRIDGE_TOKEN_ENV,
  type BridgeOptions,
  CliProvider,
  type CliProviderOptions,
  TOOL_RUN_TIMEOUT_MS,
} from "./cli.js";
import { ProviderIncompleteError, ProviderRefusalError } from "./errors.js";

/** The fields read from `claude -p --output-format json`. */
interface ClaudeReply {
  is_error: boolean;
  result?: string;
  stop_reason?: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

/**
 * Claude through the signed-in Claude Code CLI, with no settings or saved session, and none of
 * its own tools: only Crosswise's, when the step offers them.
 */
export class ClaudeCodeProvider extends CliProvider {
  readonly vendor = "anthropic" as const;

  constructor({ model = "claude-opus-5-6", command = "claude" }: CliProviderOptions = {}) {
    super(model, command);
  }

  async complete(
    { system, messages, maxTokens, signal }: CompletionRequest,
    tools?: BridgeOptions,
  ): Promise<Completion> {
    const args = ["-p", "--output-format", "json", "--model", this.model, "--effort", "medium"];
    args.push("--system-prompt", system, "--tools", "", "--strict-mcp-config");
    args.push("--no-session-persistence");
    // Safe mode would drop the bridge too, so with tools no settings are read instead: no
    // hooks, plugins or permissions of the person's own come into the run.
    args.push(...(tools ? ["--setting-sources", "", "--disable-slash-commands"] : ["--safe-mode"]));
    const env: Record<string, string> = { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens) };
    if (tools) {
      const server = {
        type: "http",
        url: tools.bridge.url,
        // Filled in from the environment by Claude Code, so the token isn't in the arguments.
        headers: { Authorization: `Bearer \${${BRIDGE_TOKEN_ENV}}` },
      };
      args.push("--mcp-config", JSON.stringify({ mcpServers: { [BRIDGE_NAME]: server } }));
      // Crosswise asks the person, so Claude Code runs each call without a prompt of its own.
      args.push("--allowedTools", ...tools.toolNames.map((name) => `mcp__${BRIDGE_NAME}__${name}`));
      Object.assign(env, {
        [BRIDGE_TOKEN_ENV]: tools.bridge.token,
        MCP_TOOL_TIMEOUT: String(TOOL_RUN_TIMEOUT_MS),
        // Off: by default Claude Code drops a call that is silent for 5 minutes, such as one
        // waiting for approval or a quiet build. The limit above still applies.
        CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
      });
    }
    const reply = await this.run({
      args,
      messages,
      env,
      signal,
      ...(tools ? { timeoutMs: TOOL_RUN_TIMEOUT_MS } : {}),
      parse: (stdout) => JSON.parse(stdout) as ClaudeReply,
    });
    if (reply.stop_reason === "refusal") {
      throw new ProviderRefusalError("anthropic", reply.result ?? "");
    }
    if (reply.is_error || !reply.result) {
      throw new ProviderIncompleteError("anthropic", reply.result || "no text in the reply");
    }
    const { usage } = reply;
    return {
      text: reply.result,
      usage: {
        inputTokens:
          usage.input_tokens +
          (usage.cache_creation_input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0),
        outputTokens: usage.output_tokens,
      },
    };
  }
}
