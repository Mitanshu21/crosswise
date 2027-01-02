import type { CodeRequest, CodeResult, Completion, CompletionRequest } from "@crosswise/core";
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
  result?: string | null;
  subtype?: string;
  stop_reason?: string | null;
  permission_denials?: { tool_name: string; tool_input?: Record<string, unknown> }[];
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

/**
 * Claude through the signed-in Claude Code CLI, with no settings or saved session. To answer, it
 * has none of its own tools, only Crosswise's when the step offers them; to code, it also gets
 * its file tools, held to the task's folder.
 */
export class ClaudeCodeProvider extends CliProvider {
  readonly vendor = "anthropic" as const;
  /** It reads and searches with its own tools, held to the task folder. */
  readonly readsFiles = true;

  constructor({ model = "claude-opus-5-6", command = "claude", alsoAt }: CliProviderOptions = {}) {
    super(model, command, alsoAt);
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
    if (tools) Object.assign(env, bridgeArgs(args, tools));
    const reply = await this.run({
      args,
      messages,
      env,
      signal,
      ...(tools ? { timeoutMs: TOOL_RUN_TIMEOUT_MS } : {}),
      parse: (stdout) => JSON.parse(stdout) as ClaudeReply,
    });
    return { text: answer(reply), usage: usageOf(reply) };
  }

  /**
   * Claude Code with its file tools only: no shell, no web, and reads and writes held to `cwd`
   * by its own permission checks, which also follow symlinks. Edits are accepted without asking
   * because the change is checked and merged, or not, as a whole.
   */
  protected async edit(
    request: CodeRequest,
    tools: BridgeOptions | undefined,
  ): Promise<CodeResult> {
    const { cwd, system, prompt, maxTurns, timeoutMs, signal } = request;
    const args = ["-p", "--output-format", "json", "--model", this.model, "--effort", "high"];
    args.push("--system-prompt", system, "--tools", EDIT_TOOLS, "--permission-mode", "acceptEdits");
    args.push("--strict-mcp-config", "--no-session-persistence", "--max-turns", String(maxTurns));
    args.push("--setting-sources", "", "--disable-slash-commands");
    const env = tools ? bridgeArgs(args, tools) : {};
    const reply = await this.run({
      args,
      messages: [{ role: "user", content: prompt }],
      env,
      signal,
      cwd,
      timeoutMs,
      parse: (stdout) => JSON.parse(stdout) as ClaudeReply,
    });
    if (reply.subtype === "error_max_turns") {
      throw new ProviderIncompleteError("anthropic", `stopped after ${maxTurns} turns, unfinished`);
    }
    const refused = (reply.permission_denials ?? []).map(({ tool_name, tool_input }) =>
      `${tool_name} ${String(tool_input?.file_path ?? tool_input?.path ?? "")}`.trim(),
    );
    return { text: answer(reply), usage: usageOf(reply), refused };
  }
}

/** The built-in tools a coding run gets: reading, searching and editing files. */
const EDIT_TOOLS = "Read,Edit,Write,Glob,Grep";

/** Points Claude Code at the bridge; returns the environment it needs. */
function bridgeArgs(args: string[], tools: BridgeOptions): Record<string, string> {
  const server = {
    type: "http",
    url: tools.bridge.url,
    // Filled in from the environment by Claude Code, so the token isn't in the arguments.
    headers: { Authorization: `Bearer \${${BRIDGE_TOKEN_ENV}}` },
  };
  args.push("--mcp-config", JSON.stringify({ mcpServers: { [BRIDGE_NAME]: server } }));
  // Crosswise checks each call itself, so Claude Code runs it without a prompt of its own.
  args.push("--allowedTools", ...tools.toolNames.map((name) => `mcp__${BRIDGE_NAME}__${name}`));
  return {
    [BRIDGE_TOKEN_ENV]: tools.bridge.token,
    MCP_TOOL_TIMEOUT: String(TOOL_RUN_TIMEOUT_MS),
    // Off: by default Claude Code drops a call that is silent for 5 minutes, such as one
    // waiting for approval or a quiet build. The limit above still applies.
    CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
  };
}

function answer(reply: ClaudeReply): string {
  if (reply.stop_reason === "refusal") {
    throw new ProviderRefusalError("anthropic", reply.result ?? "");
  }
  if (reply.is_error || !reply.result) {
    throw new ProviderIncompleteError("anthropic", reply.result || "no text in the reply");
  }
  return reply.result;
}

function usageOf({ usage }: ClaudeReply) {
  return {
    inputTokens:
      usage.input_tokens +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0),
    outputTokens: usage.output_tokens,
    cachedInputTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    manyRequests: true,
  };
}
