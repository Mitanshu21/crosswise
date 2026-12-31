import type { Completion, CompletionRequest } from "@crosswise/core";
import {
  BRIDGE_NAME,
  BRIDGE_TOKEN_ENV,
  type BridgeOptions,
  CliProvider,
  type CliProviderOptions,
  TOOL_RUN_TIMEOUT_MS,
} from "./cli.js";
import { ProviderIncompleteError } from "./errors.js";
import { DEFAULT_OPENAI_MODEL } from "./openai.js";

/** The events read from `codex exec --json`. */
type CodexEvent =
  | { type: "item.completed"; item: { type: string; text?: string } }
  | { type: "turn.completed"; usage: { input_tokens: number; output_tokens: number } }
  | { type: "turn.failed"; error: { message: string } }
  | { type: "other" };

/** Codex is a coding agent: everything that reads files, runs commands or adds context is off. */
const FEATURES_OFF = [
  "shell_tool",
  "unified_exec",
  "apps",
  "plugins",
  "multi_agent",
  "image_generation",
  "view_image",
  "browser_use",
  "computer_use",
  "goals",
  "hooks",
  "memories",
  "tool_suggest",
].flatMap((name) => ["--disable", name]);

const CONFIG = [
  'approval_policy="never"',
  'web_search="disabled"',
  'model_reasoning_effort="medium"',
  "project_doc_max_bytes=0",
  "include_permissions_instructions=false",
  "include_environment_context=false",
  "include_apps_instructions=false",
  "skills.include_instructions=false",
].flatMap((setting) => ["-c", setting]);

/** GPT through the signed-in Codex CLI. It has no output limit to pass `maxTokens` to. */
export class CodexProvider extends CliProvider {
  readonly vendor = "openai" as const;

  constructor({ model = DEFAULT_OPENAI_MODEL, command = "codex" }: CliProviderOptions = {}) {
    super(model, command);
  }

  async complete(
    { system, messages, signal }: CompletionRequest,
    tools?: BridgeOptions,
  ): Promise<Completion> {
    const args = ["exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules"];
    args.push("--skip-git-repo-check", "-s", "read-only", ...FEATURES_OFF, ...CONFIG);
    // A JSON string is also a valid TOML one, which is what -c takes.
    args.push("-c", `instructions=${JSON.stringify(system)}`);
    if (tools) {
      const server = `mcp_servers.${BRIDGE_NAME}`;
      const settings = {
        url: tools.bridge.url,
        bearer_token_env_var: BRIDGE_TOKEN_ENV,
        required: true,
        tool_timeout_sec: TOOL_RUN_TIMEOUT_MS / 1000,
        enabled_tools: tools.toolNames,
        // Crosswise asks the person, so Codex runs each call without a prompt of its own.
        default_tools_approval_mode: "approve",
      };
      for (const [key, value] of Object.entries(settings)) {
        args.push("-c", `${server}.${key}=${JSON.stringify(value)}`);
      }
    }
    args.push("-m", this.model, "-");
    const events = await this.run({
      args,
      messages,
      signal,
      parse: parseEvents,
      ...(tools
        ? { env: { [BRIDGE_TOKEN_ENV]: tools.bridge.token }, timeoutMs: TOOL_RUN_TIMEOUT_MS }
        : {}),
    });
    let text = "";
    for (const event of events) {
      if (event.type === "turn.failed") {
        throw new ProviderIncompleteError("openai", event.error.message);
      }
      // Earlier messages are progress notes; the last one is the answer.
      if (event.type === "item.completed" && event.item.type === "agent_message") {
        text = event.item.text ?? "";
      }
    }
    if (!text) throw new ProviderIncompleteError("openai", "no text in the reply");
    const done = events.find((event) => event.type === "turn.completed");
    if (!done) throw new ProviderIncompleteError("openai", "no token usage reported");
    return {
      text,
      usage: { inputTokens: done.usage.input_tokens, outputTokens: done.usage.output_tokens },
    };
  }
}

function parseEvents(stdout: string): CodexEvent[] {
  const events = stdout.trim().split("\n");
  return events.map((line) => JSON.parse(line) as CodexEvent);
}
