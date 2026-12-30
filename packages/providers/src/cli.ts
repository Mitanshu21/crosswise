import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import type {
  Completion,
  CompletionRequest,
  StepRequest,
  StepResponse,
  ToolCallingProvider,
  TurnMessage,
  Vendor,
} from "@crosswise/core";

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

export interface CliProviderOptions {
  model?: string;
  /** The CLI to run; defaults to the vendor's own command on the PATH. */
  command?: string;
}

interface CliRun<T> {
  args: string[];
  messages: CompletionRequest["messages"];
  env?: Record<string, string>;
  signal: AbortSignal | undefined;
  /** Reads the output; throws when it isn't a reply. */
  parse: (stdout: string) => T;
}

/**
 * A model behind a vendor's CLI signed in on this machine, for personal local use. Each call is
 * one process, and Crosswise tools aren't supported.
 */
export abstract class CliProvider implements ToolCallingProvider {
  abstract readonly vendor: Vendor;
  abstract complete(request: CompletionRequest): Promise<Completion>;

  constructor(
    readonly model: string,
    private readonly command: string,
  ) {}

  async step({ tools, messages, ...request }: StepRequest): Promise<StepResponse> {
    if (tools.length > 0) throw new Error(`${this.command} can't use Crosswise tools`);
    const { text, usage } = await this.complete({ ...request, messages: messages.map(toChat) });
    return { turn: { role: "assistant", text, toolCalls: [], raw: undefined }, usage };
  }

  protected run<T>({ args, messages, env, signal, parse }: CliRun<T>): Promise<T> {
    const passed: NodeJS.ProcessEnv = { ...env };
    for (const name of PASSED_ENV) if (process.env[name]) passed[name] = process.env[name];
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.command,
        args,
        // Away from any project, so nothing in the working folder reaches the model.
        { cwd: tmpdir(), env: passed, maxBuffer: 16 * 1024 * 1024, timeout: 600_000, signal },
        (error, stdout, stderr) => {
          if (signal?.aborted) return reject(signal.reason);
          try {
            // A failed call exits non-zero but still prints its reply.
            resolve(parse(stdout));
          } catch {
            // Not error.message: that repeats the whole command, notes included.
            const code = error?.code === "ENOENT" ? "command not found" : error?.code;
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

function toChat(message: TurnMessage) {
  if (message.role === "tool") throw new Error("A CLI provider can't read tool results");
  return "toolCalls" in message ? { role: message.role, content: message.text } : message;
}

/** A CLI takes one prompt, so a longer conversation is written out as a transcript. */
function toPrompt(messages: CompletionRequest["messages"]): string {
  if (messages.length === 1) return messages[0]?.content ?? "";
  return messages.map(({ role, content }) => `[${role}]\n${content}`).join("\n\n");
}
