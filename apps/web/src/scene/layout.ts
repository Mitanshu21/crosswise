import type { AgentLive } from "../store";

/** Where one agent stands on the floor. */
export interface Placement {
  agent: AgentLive;
  x: number;
  z: number;
}

/** Where one task's agents gather. */
export interface Station {
  taskId: string;
  x: number;
  z: number;
}

export interface Layout {
  stations: Station[];
  placements: Placement[];
  /** Distance from the centre to the farthest agent, to frame the camera. */
  extent: number;
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
export const STATION_SPACING = 3.4;
export const AGENT_RADIUS = 0.75;

/**
 * Puts each task's agents on a sunflower spiral, oldest task in the middle, so a new task
 * lands on the rim and the others stay where they were.
 */
export function layout(
  agents: readonly AgentLive[],
  taskOrder: ReadonlyMap<string, number>,
): Layout {
  const byTask = new Map<string, AgentLive[]>();
  for (const agent of agents) {
    const group = byTask.get(agent.taskId);
    if (group) group.push(agent);
    else byTask.set(agent.taskId, [agent]);
  }
  const rank = (taskId: string) => taskOrder.get(taskId) ?? Number.MAX_SAFE_INTEGER;
  const taskIds = [...byTask.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));

  const stations: Station[] = [];
  const placements: Placement[] = [];
  let extent = 0;
  taskIds.forEach((taskId, i) => {
    const r = STATION_SPACING * Math.sqrt(i);
    const x = r * Math.cos(i * GOLDEN_ANGLE);
    const z = r * Math.sin(i * GOLDEN_ANGLE);
    stations.push({ taskId, x, z });
    // The doer stands on the left and its reviewer on the right.
    const group = (byTask.get(taskId) ?? []).sort(
      (a, b) =>
        Number(a.role === "reviewer") - Number(b.role === "reviewer") ||
        a.agentId.localeCompare(b.agentId),
    );
    const n = group.length;
    group.forEach((agent, k) => {
      const angle = Math.PI + (2 * Math.PI * k) / n;
      const offset = n === 1 ? 0 : AGENT_RADIUS;
      placements.push({ agent, x: x + offset * Math.cos(angle), z: z + offset * Math.sin(angle) });
    });
    extent = Math.max(extent, r + AGENT_RADIUS);
  });
  return { stations, placements, extent };
}
