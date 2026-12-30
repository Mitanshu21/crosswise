import type { Completion, CompletionRequest } from "@crosswise/core";
import { CliProvider, type CliProviderOptions } from "./cli.js";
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

/** Claude through the signed-in Claude Code CLI, with no tools, settings or saved session. */
export class ClaudeCodeProvider extends CliProvider {
  readonly vendor = "anthropic" as const;

  constructor({ model = "claude-opus-5-6", command = "claude" }: CliProviderOptions = {}) {
    super(model, command);
  }

  async complete({ system, messages, maxTokens, signal }: CompletionRequest): Promise<Completion> {
    const args = ["-p", "--output-format", "json", "--model", this.model, "--effort", "medium"];
    args.push("--system-prompt", system, "--tools", "", "--safe-mode", "--strict-mcp-config");
    args.push("--no-session-persistence");
    const reply = await this.run({
      args,
      messages,
      env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens) },
      signal,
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
