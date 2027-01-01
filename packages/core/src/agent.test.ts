import { describe, expect, it, vi } from "vitest";
import { type ApprovalRequest, DECLINED, MaxStepsError, runAgent, type Tool } from "./agent.js";
import { BudgetExceededError, TokenBudget } from "./budget.js";
import { EventBus } from "./events.js";
import type { StepRequest, ToolCallingProvider } from "./provider.js";
import { ScriptedToolProvider } from "./testing.js";

/** A provider that runs tools in its own loop, as a CLI agent does, then answers. */
function selfCalling(
  calls: Array<{ name: string; input?: unknown }>,
  seen: StepRequest[] = [],
): ToolCallingProvider {
  return {
    vendor: "anthropic",
    model: "cli",
    complete: async () => ({ text: "", usage: { inputTokens: 0, outputTokens: 0 } }),
    async step(request) {
      seen.push(request);
      const outputs = [];
      for (const { name, input = {} } of calls) {
        const result = await request.callTool?.({ name, input });
        outputs.push(`${result?.isError ? "error" : "ok"}: ${result?.content}`);
      }
      return {
        turn: { role: "assistant", text: outputs.join("\n"), toolCalls: [], raw: undefined },
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
}

const readTool = (name: string, run: Tool["run"] = async () => `${name} output`): Tool => ({
  name,
  description: `Reads ${name}`,
  inputSchema: { type: "object" },
  readOnly: true,
  run,
});

const writeTool = (run: Tool["run"] = async () => "sent"): Tool => ({
  name: "send",
  description: "Sends a message",
  inputSchema: { type: "object" },
  readOnly: false,
  run,
});

const base = { taskId: "t1", agentId: "a1", system: "Help.", ask: "Do it" };
const call = (name: string, id = name, input: unknown = {}) => ({ id, name, input });

describe("runAgent", () => {
  it("finishes when a turn has no tool calls", async () => {
    const provider = new ScriptedToolProvider("anthropic", [{ text: "Done" }]);
    const run = await runAgent({ ...base, provider, tools: [] });
    expect(run).toMatchObject({ text: "Done", steps: 1, evidence: [] });
    expect(provider.stepRequests[0]?.messages).toEqual([{ role: "user", content: "Do it" }]);
  });

  it("runs read tools, feeds results back and records evidence in call order", async () => {
    const provider = new ScriptedToolProvider("openai", [
      { toolCalls: [call("prs", "c1", { state: "open" }), call("issues", "c2")] },
      { text: "2 PRs" },
    ]);
    const run = await runAgent({
      ...base,
      provider,
      tools: [readTool("prs"), readTool("issues")],
    });
    expect(run.text).toBe("2 PRs");
    expect(run.steps).toBe(2);
    expect(run.evidence).toEqual([
      { tool: "prs", input: { state: "open" }, output: "prs output", isError: false },
      { tool: "issues", input: {}, output: "issues output", isError: false },
    ]);
    expect(provider.stepRequests[1]?.messages.at(-1)).toEqual({
      role: "tool",
      results: [
        { callId: "c1", content: "prs output", isError: false },
        { callId: "c2", content: "issues output", isError: false },
      ],
    });
    expect(provider.stepRequests[0]?.tools.map((t) => t.name)).toEqual(["prs", "issues"]);
  });

  it("runs reads in parallel", async () => {
    let active = 0;
    let peak = 0;
    const slow: Tool["run"] = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return "ok";
    };
    const provider = new ScriptedToolProvider("openai", [
      { toolCalls: [call("a"), call("b"), call("c")] },
      { text: "done" },
    ]);
    await runAgent({
      ...base,
      provider,
      tools: [readTool("a", slow), readTool("b", slow), readTool("c", slow)],
    });
    expect(peak).toBe(3);
  });

  it("asks before a write and runs it only after approval, after earlier calls finish", async () => {
    const order: string[] = [];
    const read = readTool("prs", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push("read");
      return "r";
    });
    const write = writeTool(async () => {
      order.push("write");
      return "sent";
    });
    const approve = vi.fn(async () => true);
    const provider = new ScriptedToolProvider("anthropic", [
      { toolCalls: [call("prs"), call("send", "s1", { to: "a@b.c" })] },
      { text: "Sent" },
    ]);
    const bus = new EventBus();
    await runAgent({ ...base, provider, tools: [read, write], approve, bus, newId: () => "ap1" });
    expect(order).toEqual(["read", "write"]);
    // The approver sees what the agent read first, including reads from the same turn.
    expect(approve).toHaveBeenCalledWith({
      approvalId: "ap1",
      call: call("send", "s1", { to: "a@b.c" }),
      tool: write,
      evidence: [{ tool: "prs", input: {}, output: "r", isError: false }],
    });
    const types = bus.since(0).map(({ event }) => event.type);
    expect(types).toContain("approval.requested");
  });

  it("tells the model when a write is declined, and declines when no approver is set", async () => {
    const run = vi.fn(async () => "sent");
    for (const approve of [async () => false, undefined]) {
      const provider = new ScriptedToolProvider("openai", [
        { toolCalls: [call("send")] },
        { text: "Not sent" },
      ]);
      const result = await runAgent({
        ...base,
        provider,
        tools: [writeTool(run)],
        ...(approve ? { approve } : {}),
      });
      expect(result.evidence[0]).toMatchObject({ output: DECLINED, isError: true });
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("returns tool errors and unknown tools to the model instead of failing", async () => {
    const provider = new ScriptedToolProvider("openai", [
      { toolCalls: [call("broken"), call("missing")] },
      { text: "Handled" },
    ]);
    const broken = readTool("broken", async () => {
      throw new Error("API down");
    });
    const run = await runAgent({ ...base, provider, tools: [broken] });
    expect(run.evidence).toEqual([
      { tool: "broken", input: {}, output: "API down", isError: true },
      { tool: "missing", input: {}, output: "Unknown tool: missing", isError: true },
    ]);
  });

  it("refuses bad input before asking for approval or running the tool", async () => {
    const run = vi.fn(async () => "sent");
    const approve = vi.fn(async () => true);
    const write: Tool = {
      ...writeTool(run),
      check: (input) => ((input as { to?: unknown }).to ? undefined : "to is required"),
    };
    const throwing: Tool = {
      ...readTool("peek", run),
      check: () => {
        throw new Error("checker broke");
      },
    };
    const provider = new ScriptedToolProvider("anthropic", [
      { text: "", toolCalls: [call("send", "c1", {}), call("peek", "c2")] },
      { text: "Done" },
    ]);
    const result = await runAgent({
      ...base,
      provider,
      tools: [write, throwing],
      approve,
      bus: new EventBus(),
    });
    expect(approve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(result.evidence.map((e) => [e.output, e.isError])).toEqual([
      ["Invalid input for send: to is required", true],
      ["Invalid input for peek: checker broke", true],
    ]);
  });

  it("stops after maxSteps and marks the agent as errored", async () => {
    const bus = new EventBus();
    const provider = new ScriptedToolProvider("openai", [
      { toolCalls: [call("a")] },
      { toolCalls: [call("a")] },
    ]);
    await expect(
      runAgent({ ...base, provider, tools: [readTool("a")], maxSteps: 2, bus }),
    ).rejects.toBeInstanceOf(MaxStepsError);
    expect(bus.since(0).at(-1)?.event).toMatchObject({ state: "error", label: "MaxStepsError" });
  });

  it("charges the budget, clamps output and stops when it runs out", async () => {
    const budget = new TokenBudget(20);
    const provider = new ScriptedToolProvider("openai", [
      { toolCalls: [call("a")] },
      { toolCalls: [call("a")] },
      { text: "never" },
    ]);
    await expect(
      runAgent({ ...base, provider, tools: [readTool("a")], budget }),
    ).rejects.toBeInstanceOf(BudgetExceededError);
    expect(provider.stepRequests.map((r) => r.maxTokens)).toEqual([20, 5]);
  });

  it("stops on abort, also while waiting for approval", async () => {
    const controller = new AbortController();
    const provider = new ScriptedToolProvider("openai", [{ toolCalls: [call("send")] }]);
    const approve = async () => {
      controller.abort();
      return true;
    };
    const run = vi.fn(async () => "sent");
    await expect(
      runAgent({ ...base, provider, tools: [writeTool(run)], approve, signal: controller.signal }),
    ).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });

  it("stops when aborted while an approval never answers", async () => {
    const controller = new AbortController();
    const bus = new EventBus();
    const provider = new ScriptedToolProvider("openai", [{ toolCalls: [call("send")] }]);
    const run = vi.fn(async () => "sent");
    let seenSignal: AbortSignal | undefined;
    const approve = ({ signal }: { signal?: AbortSignal }) => {
      seenSignal = signal;
      return new Promise<boolean>(() => {});
    };
    setTimeout(() => controller.abort(), 10);
    await expect(
      runAgent({
        ...base,
        provider,
        tools: [writeTool(run)],
        approve,
        bus,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(seenSignal).toBe(controller.signal);
    expect(run).not.toHaveBeenCalled();
    const events = bus.since(0).map(({ event }) => event);
    expect(events.find((e) => e.type === "approval.resolved")).toMatchObject({ approved: false });
    expect(events.at(-1)).toMatchObject({ state: "error" });
  });

  it("fails the run when the approver throws", async () => {
    const bus = new EventBus();
    const provider = new ScriptedToolProvider("openai", [{ toolCalls: [call("send")] }]);
    const run = vi.fn(async () => "sent");
    const approve = async () => {
      throw new Error("approval store down");
    };
    await expect(
      runAgent({ ...base, provider, tools: [writeTool(run)], approve, bus }),
    ).rejects.toThrow("approval store down");
    expect(run).not.toHaveBeenCalled();
    expect(bus.since(0).at(-1)?.event).toMatchObject({ state: "error" });
  });

  it("approves only on a literal true", async () => {
    const provider = new ScriptedToolProvider("openai", [
      { toolCalls: [call("send")] },
      { text: "done" },
    ]);
    const run = vi.fn(async () => "sent");
    const approve = (async () => "yes") as unknown as () => Promise<boolean>;
    const result = await runAgent({ ...base, provider, tools: [writeTool(run)], approve });
    expect(run).not.toHaveBeenCalled();
    expect(result.evidence[0]?.output).toBe(DECLINED);
  });

  it("starts a read listed after a write only once the write has run", async () => {
    const order: string[] = [];
    const provider = new ScriptedToolProvider("openai", [
      { toolCalls: [call("send"), call("prs")] },
      { text: "done" },
    ]);
    const approve = async () => {
      order.push("approve");
      return true;
    };
    await runAgent({
      ...base,
      provider,
      approve,
      tools: [
        writeTool(async () => {
          order.push("write");
          return "sent";
        }),
        readTool("prs", async () => {
          order.push("read");
          return "r";
        }),
      ],
    });
    expect(order).toEqual(["approve", "write", "read"]);
  });

  it("reports how each approval was resolved", async () => {
    const bus = new EventBus();
    const provider = new ScriptedToolProvider("openai", [
      { toolCalls: [call("send")] },
      { text: "done" },
    ]);
    await runAgent({
      ...base,
      provider,
      tools: [writeTool()],
      approve: async () => false,
      bus,
      newId: () => "ap9",
    });
    const resolved = bus.since(0).find(({ event }) => event.type === "approval.resolved");
    expect(resolved?.event).toMatchObject({ approvalId: "ap9", approved: false });
  });

  it("runs a provider's own tool calls through the same checks and approvals", async () => {
    const bus = new EventBus();
    const events: string[] = [];
    bus.subscribe(({ event }) => events.push(event.type));
    const approve = vi.fn(async (_: ApprovalRequest) => true);
    const seen: StepRequest[] = [];
    const run = await runAgent({
      ...base,
      bus,
      approve,
      provider: selfCalling(
        [{ name: "prs" }, { name: "send", input: { to: "a" } }, { name: "nope" }],
        seen,
      ),
      tools: [readTool("prs"), writeTool()],
    });
    expect(run.text).toBe("ok: prs output\nok: sent\nerror: Unknown tool: nope");
    expect(seen[0]?.tools.map((t) => [t.name, t.readOnly])).toEqual([
      ["prs", true],
      ["send", false],
    ]);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]?.[0]).toMatchObject({
      call: { name: "send", input: { to: "a" } },
      evidence: [{ tool: "prs", output: "prs output" }],
    });
    expect(run.evidence.map((e) => [e.tool, e.isError])).toEqual([
      ["prs", false],
      ["send", false],
      ["nope", true],
    ]);
    expect(run.steps).toBe(4);
    expect(events).toContain("approval.resolved");
  });

  it("declines a provider's own write without an approver, and caps its calls at maxSteps", async () => {
    const run = await runAgent({
      ...base,
      maxSteps: 3,
      provider: selfCalling([{ name: "send" }, { name: "prs" }, { name: "prs" }]),
      tools: [readTool("prs"), writeTool()],
    });
    expect(run.text).toBe(
      `error: ${DECLINED}\nok: prs output\nerror: Step limit of 3 reached. Finish now.`,
    );
    expect(run.steps).toBe(3);
    // The reviewer sees that the agent kept calling.
    expect(run.evidence.at(-1)).toMatchObject({ tool: "prs", isError: true });
  });

  it("gives up on a provider's own call when the provider does", async () => {
    const stop = new AbortController();
    let result: Promise<unknown> | undefined;
    const provider: ToolCallingProvider = {
      ...selfCalling([]),
      async step(request) {
        result = request.callTool?.({ name: "send", input: {} }, stop.signal);
        await vi.waitFor(() => expect(approve).toHaveBeenCalled());
        stop.abort(new Error("CLI finished"));
        await result?.catch(() => {});
        // A call that starts after the provider gave up never runs or asks.
        await expect(request.callTool?.({ name: "send", input: {} }, stop.signal)).rejects.toThrow(
          "CLI finished",
        );
        return {
          turn: { role: "assistant", text: "done", toolCalls: [], raw: undefined },
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    };
    const approve = vi.fn((_: { signal?: AbortSignal }) => new Promise<boolean>(() => {}));
    const run = await runAgent({ ...base, provider, approve, tools: [writeTool()] });
    await expect(result).rejects.toThrow("CLI finished");
    // The reviewer sees both calls, and that neither ran.
    expect(run.evidence).toEqual([
      { tool: "send", input: {}, output: "Never ran: CLI finished", isError: true },
      { tool: "send", input: {}, output: "Never ran: CLI finished", isError: true },
    ]);
    expect(approve.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("records a provider's own call that was given up on while it ran", async () => {
    const stop = new AbortController();
    const tool = writeTool(
      (_, { signal }) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason));
          stop.abort(new Error("The agent hung up"));
        }),
    );
    const provider: ToolCallingProvider = {
      ...selfCalling([]),
      async step(request) {
        await request.callTool?.({ name: "send", input: {} }, stop.signal).catch(() => {});
        return {
          turn: { role: "assistant", text: "done", toolCalls: [], raw: undefined },
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    };
    const run = await runAgent({ ...base, provider, approve: async () => true, tools: [tool] });
    expect(run.evidence).toMatchObject([
      { output: expect.stringMatching(/may have partly run: The agent hung up/), isError: true },
    ]);
  });

  it("runs a provider's own writes one at a time, after the calls before them", async () => {
    const order: string[] = [];
    let release = () => {};
    const slowRead = readTool("prs", async () => {
      order.push("read start");
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      order.push("read end");
      return "prs output";
    });
    const write = writeTool(async () => {
      order.push("write");
      return "sent";
    });
    const seen: unknown[][] = [];
    const provider: ToolCallingProvider = {
      ...selfCalling([]),
      async step(request) {
        const read = request.callTool?.({ name: "prs", input: {} });
        const first = request.callTool?.({ name: "send", input: {} });
        const second = request.callTool?.({ name: "send", input: {} });
        await vi.waitFor(() => expect(order).toEqual(["read start"]));
        release();
        await Promise.all([read, first, second]);
        return {
          turn: { role: "assistant", text: "done", toolCalls: [], raw: undefined },
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    };
    const approve = vi.fn(async (request: ApprovalRequest) => {
      seen.push(request.evidence.map((e) => e.tool));
      return true;
    });
    await runAgent({ ...base, provider, approve, tools: [slowRead, write] });
    expect(order).toEqual(["read start", "read end", "write", "write"]);
    expect(seen).toEqual([["prs"], ["prs", "send"]]);
  });

  it("rejects duplicate tool names and bad limits", async () => {
    const provider = new ScriptedToolProvider("openai", []);
    await expect(
      runAgent({ ...base, provider, tools: [readTool("a"), readTool("a")] }),
    ).rejects.toThrow(/unique/);
    await expect(runAgent({ ...base, provider, tools: [], maxSteps: 0 })).rejects.toThrow(
      RangeError,
    );
  });

  it("publishes start, thinking, tool and done states for the live view", async () => {
    const bus = new EventBus();
    const provider = new ScriptedToolProvider("anthropic", [
      { toolCalls: [call("prs")] },
      { text: "done" },
    ]);
    await runAgent({ ...base, provider, tools: [readTool("prs")], bus, now: () => 1 });
    const seq = bus.since(0).map(({ event: e }) => `${e.type}${"state" in e ? `:${e.state}` : ""}`);
    expect(seq).toEqual([
      "agent.started",
      "agent.state:thinking",
      "usage",
      "tool.called",
      "agent.state:tool",
      "agent.state:thinking",
      "usage",
      "agent.state:done",
    ]);
  });
});
