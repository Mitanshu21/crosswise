import { describe, expect, it } from "vitest";
import { agentFixture as agent } from "./fixtures";
import { AGENT_RADIUS, layout } from "./layout";

const order = (...ids: string[]) => new Map(ids.map((id, i) => [id, i]));

describe("layout", () => {
  it("puts the oldest task in the middle with its doer left of its reviewer", () => {
    const result = layout([agent("a", "reviewer"), agent("a", "doer")], order("a"));
    expect(result.stations).toEqual([{ taskId: "a", x: 0, z: 0 }]);
    const [doer, reviewer] = result.placements;
    expect(doer?.agent.role).toBe("doer");
    expect(reviewer?.agent.role).toBe("reviewer");
    expect(doer?.x).toBeCloseTo(-AGENT_RADIUS);
    expect(reviewer?.x).toBeCloseTo(AGENT_RADIUS);
    expect(result.extent).toBeCloseTo(AGENT_RADIUS);
  });

  it("centres a lone agent on its platform", () => {
    const [only] = layout([agent("a", "doer")], order("a")).placements;
    expect(only?.x).toBeCloseTo(0);
    expect(only?.z).toBeCloseTo(0);
  });

  it("keeps existing tasks in place when a newer one arrives", () => {
    const before = layout([agent("a", "doer"), agent("b", "doer")], order("a", "b"));
    const after = layout(
      [agent("c", "doer"), agent("a", "doer"), agent("b", "doer")],
      order("a", "b", "c"),
    );
    expect(after.stations.slice(0, 2)).toEqual(before.stations);
    expect(after.stations[2]?.taskId).toBe("c");
  });

  it("keeps platforms apart and agents of a task next to each other", () => {
    const ids = Array.from({ length: 25 }, (_, i) => `t${i}`);
    const agents = ids.flatMap((id) => [agent(id, "doer"), agent(id, "reviewer")]);
    const result = layout(agents, order(...ids));
    expect(result.placements).toHaveLength(50);
    for (let i = 0; i < result.placements.length; i += 2) {
      expect(result.placements[i]?.agent.taskId).toBe(result.placements[i + 1]?.agent.taskId);
    }
    let closest = Number.POSITIVE_INFINITY;
    for (const a of result.stations) {
      for (const b of result.stations) {
        if (a !== b) closest = Math.min(closest, Math.hypot(a.x - b.x, a.z - b.z));
      }
    }
    // Platforms are 2.9 wide, so this leaves a gap between neighbours.
    expect(closest).toBeGreaterThan(3);
    expect(result.extent).toBeGreaterThan(0);
  });

  it("places tasks it has no age for after the rest", () => {
    const result = layout([agent("unknown", "doer"), agent("a", "doer")], order("a"));
    expect(result.stations.map((s) => s.taskId)).toEqual(["a", "unknown"]);
  });
});
