import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type {
  CodeRequest,
  CodeResult,
  CodingAgent,
  Completion,
  CompletionRequest,
  StepRequest,
  StepResponse,
  ToolCallingProvider,
  TurnMessage,
  Vendor,
} from "@crosswise/core";
import { openToolBridge, type ToolBridge } from "./bridge.js";

/** Where the bridge's token reaches the CLI, so it never shows in the command line. */
export const BRIDGE_TOKEN_ENV = "CROSSWISE_MCP_TOKEN";
/** The MCP server name the CLI sees, so its tools show up as `mcp__crosswise__<name>`. */
export const BRIDGE_NAME = "crosswise";
/** How long a run with tools may take, approvals included. */
export const TOOL_RUN_TIMEOUT_MS = 3_600_000;

/** All a CLI gets from the environment: no API keys, so it uses its own sign-in. */
const PASSED_ENV = [
  "HOME",
  "PATH",
  "USER",
  "LANG",
  "TMPDIR",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
];

function cliEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...extra };
  for (const name of PASSED_ENV) if (process.env[name]) env[name] = process.env[name];
  return env;
}

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export interface CliProviderOptions {
  model?: string;
  /** The CLI to run; defaults to the vendor's own command on the PATH. */
  command?: string;
  /** Full paths to try when the command isn't on the PATH. */
  alsoAt?: readonly string[];
}

interface CliRun<T> {
  args: string[];
  messages: CompletionRequest["messages"];
  env?: Record<string, string>;
  signal: AbortSignal | undefined;
  timeoutMs?: number;
  /** Where the CLI runs; by default away from any project. */
  cwd?: string;
  /** Reads the output; throws when it isn't a reply. */
  parse: (stdout: string) => T;
}

/** What a CLI adds to its command line to use the bridge's tools. */
export interface BridgeOptions {
  bridge: ToolBridge;
  toolNames: readonly string[];
}

/**
 * A model behind a vendor's CLI signed in on this machine, for personal local use. Each call is
 * one process. Crosswise tools reach it through a bridge: the CLI calls them in its own loop,
 * and each call goes through Crosswise's checks and approvals as usual.
 */
export abstract class CliProvider implements ToolCallingProvider, CodingAgent {
  abstract readonly vendor: Vendor;
  abstract readonly readsFiles: boolean;
  /** A CLI gets no API key, so it always runs on the person's own sign-in. */
  readonly plan = true;
  /** With `tools`, the CLI can call Crosswise's tools and nothing else. */
  abstract complete(request: CompletionRequest, tools?: BridgeOptions): Promise<Completion>;
  /** Edits code in `cwd` with the CLI's own file tools, locked to that folder, and no shell. */
  protected abstract edit(
    request: CodeRequest,
    tools: BridgeOptions | undefined,
  ): Promise<CodeResult>;

  constructor(
    readonly model: string,
    private readonly command: string,
    private readonly alsoAt: readonly string[] = [],
  ) {}

  /**
   * The program to run, or undefined when it isn't on this machine. Looked up for each run, so
   * installing it needs no restart.
   */
  get program(): string | undefined {
    if (isAbsolute(this.command)) return isProgram(this.command) ? this.command : undefined;
    const folders = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
    return [...folders.map((folder) => join(folder, this.command)), ...this.alsoAt].find(isProgram);
  }

  async step({ tools, messages, callTool, ...request }: StepRequest): Promise<StepResponse> {
    const chat = { ...request, messages: messages.map(toChat) };
    if (tools.length === 0) return turn(await this.complete(chat));
    if (!callTool) throw new Error(`${this.command} needs callTool to use Crosswise tools`);
    return turn(await this.#withBridge(tools, callTool, (bridge) => this.complete(chat, bridge)));
  }

  code(request: CodeRequest): Promise<CodeResult> {
    if (request.tools.length === 0) return this.edit(request, undefined);
    return this.#withBridge(request.tools, request.callTool, (bridge) =>
      this.edit(request, bridge),
    );
  }

  async #withBridge<T>(
    tools: StepRequest["tools"],
    callTool: NonNullable<StepRequest["callTool"]>,
    use: (bridge: BridgeOptions) => Promise<T>,
  ): Promise<T> {
    const bridge = await openToolBridge(tools, callTool);
    try {
      return await use({ bridge, toolNames: tools.map((t) => t.name) });
    } finally {
      await bridge.close();
    }
  }

  /** True when `command` lists `option` in its help, as CLI versions differ in what they accept. */
  protected supports(command: string, option: string): Promise<boolean> {
    return new Promise((resolve) => {
      const child = execFile(
        this.program ?? this.command,
        [command, "--help"],
        { cwd: tmpdir(), env: cliEnv(), timeout: 10_000 },
        // A CLI that can't even print its help says why when it's run for real.
        (error, stdout) => resolve(!error && stdout.split(/[\s,=]+/).includes(option)),
      );
      child.stdin?.on("error", () => {});
      child.stdin?.end();
    });
  }

  protected run<T>({ args, messages, env, signal, parse, timeoutMs, cwd }: CliRun<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.program ?? this.command,
        args,
        // Away from any project unless given one, so nothing else there reaches the model.
        {
          cwd: cwd ?? tmpdir(),
          env: cliEnv(env),
          // A long coding run reports every tool result it saw.
          maxBuffer: 64 * 1024 * 1024,
          timeout: timeoutMs ?? 600_000,
          signal,
        },
        (error, stdout, stderr) => {
          if (signal?.aborted) return reject(signal.reason);
          if (error?.killed) {
            const minutes = Math.round((timeoutMs ?? 600_000) / 60_000);
            return reject(
              new Error(`${this.command} ran too long and was stopped after ${minutes} minutes`),
            );
          }
          try {
            // A failed call exits non-zero but still prints its reply.
            resolve(parse(stdout));
          } catch {
            // Not error.message: that repeats the whole command, notes included.
            // A folder that is gone gives the same error as a command that is.
            const missing = error?.code === "ENOENT" && (!cwd || existsSync(cwd));
            const code = missing
              ? `command not found. Install ${this.command} and sign in, or start Crosswise with its folder on the PATH`
              : error?.code;
            const why = stderr.trim().slice(0, 500) || code || "unreadable reply";
            reject(new Error(`${this.command} failed: ${why}`));
          }
        },
      );
      // The CLI can exit before reading its input; the callback above reports why.
      child.stdin?.on("error", () => {});
      child.stdin?.end(toPrompt(messages));
    });
  }
}

/** The CLI ran any tools itself, so its answer is a final turn. */
function turn({ text, usage }: Completion): StepResponse {
  return { turn: { role: "assistant", text, toolCalls: [], raw: undefined }, usage };
}

function toChat(message: TurnMessage) {
  if (message.role === "tool") throw new Error("A CLI provider can't read tool results");
  return "toolCalls" in message ? { role: message.role, content: message.text } : message;
}

/** A CLI takes one prompt, so a longer conversation is written out as a transcript. */
function toPrompt(messages: CompletionRequest["messages"]): string {
  if (messages.length === 1) return messages[0]?.content ?? "";
  return messages.map(({ role, content }) => `[${role}]\n${content}`).join("\n\n");
}
