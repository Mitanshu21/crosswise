import type { AgentLive } from "../store";

/** An agent as the store holds it, for tests. */
export function agentFixture(
  taskId: string,
  role: AgentLive["role"],
  patch: Partial<AgentLive> = {},
): AgentLive {
  return {
    agentId: `${taskId}:${role}`,
    taskId,
    vendor: role === "doer" ? "anthropic" : "openai",
    model: "m",
    role,
    state: "thinking",
    label: role === "doer" ? "Working" : "Reviewing",
    inputTokens: 0,
    outputTokens: 0,
    updatedAt: 0,
    ...patch,
  };
}
