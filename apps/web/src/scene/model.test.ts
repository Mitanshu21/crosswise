import {
  BufferAttribute,
  BufferGeometry,
  Color,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  Vector3,
} from "three";
import { describe, expect, it } from "vitest";
import type { AgentLive } from "../store";
import { agentFixture as agent } from "./fixtures";
import { layout } from "./layout";
import { COLORS, SceneModel, type Targets } from "./model";

function targets(capacity = 64) {
  const mesh = () => new InstancedMesh(new BufferGeometry(), new MeshBasicMaterial(), capacity);
  const geometry = new BufferGeometry();
  const position = new BufferAttribute(new Float32Array(capacity * 6), 3);
  const color = new BufferAttribute(new Float32Array(capacity * 6), 3);
  const value: Targets = {
    agents: mesh(),
    rings: mesh(),
    platforms: mesh(),
    packets: mesh(),
    links: { position, color, setDrawRange: (s, c) => geometry.setDrawRange(s, c) },
  };
  return { ...value, drawn: () => geometry.drawRange.count };
}

/** Lays agents out with tasks ranked by where each task first appears in the list. */
function place(agents: AgentLive[]) {
  const order = new Map<string, number>();
  for (const a of agents) if (!order.has(a.taskId)) order.set(a.taskId, order.size);
  return layout(agents, order);
}

/** Runs the model for `seconds` at 60 frames a second. */
function run(model: SceneModel, t: ReturnType<typeof targets>, seconds: number, reduced = false) {
  let busy = false;
  for (let f = 0; f < seconds * 60; f++) busy = model.step(f / 60, 1 / 60, t, reduced);
  return busy;
}

const positionOf = (mesh: InstancedMesh, i: number) => {
  const m = new Matrix4();
  mesh.getMatrixAt(i, m);
  return new Vector3().setFromMatrixPosition(m);
};

describe("SceneModel", () => {
  it("fades new agents in, then out and away when they leave", () => {
    const model = new SceneModel();
    const t = targets();
    model.sync(place([agent("a", "doer"), agent("a", "reviewer")]));
    expect(model.entries.map((e) => e.scale)).toEqual([0, 0]);
    run(model, t, 1);
    expect(model.entries.map((e) => e.scale)).toEqual([1, 1]);
    expect(t.agents.count).toBe(2);
    expect(t.platforms.count).toBe(1);

    model.sync(place([]));
    expect(model.agentAt(0)).toBeUndefined();
    const busy = run(model, t, 1);
    expect(model.entries).toHaveLength(0);
    expect(t.agents.count).toBe(0);
    expect(t.platforms.count).toBe(0);
    expect(busy).toBe(false);
  });

  it("glides an agent to its new spot instead of jumping", () => {
    const model = new SceneModel();
    const t = targets();
    model.sync(place([agent("a", "doer")]));
    run(model, t, 1);
    // A second task makes the first one's doer step left of its new reviewer.
    model.sync(place([agent("a", "doer"), agent("a", "reviewer")]));
    model.step(1, 1 / 60, t, false);
    const doer = model.entries.find((e) => e.role === "doer");
    expect(doer?.x).toBeLessThan(0);
    expect(doer?.x).toBeGreaterThan(doer?.tx ?? 0);
    run(model, t, 2);
    expect(doer?.x).toBeCloseTo(doer?.tx ?? 0, 3);
  });

  it("links agents of the same task only", () => {
    const model = new SceneModel();
    const t = targets();
    model.sync(place([agent("a", "doer"), agent("b", "doer"), agent("a", "reviewer")]));
    run(model, t, 1);
    // Agents of one task sit together, so there is one link, not two.
    expect(model.entries.map((e) => e.taskId)).toEqual(["a", "a", "b"]);
    expect(t.drawn()).toBe(2);
  });

  it("keeps a running task's agents together while another task's agent leaves", () => {
    const model = new SceneModel();
    const t = targets();
    model.sync(place([agent("a", "doer"), agent("b", "doer")]));
    run(model, t, 1);
    model.sync(layout([agent("b", "doer"), agent("b", "reviewer")], new Map([["b", 0]])));
    model.step(1, 1 / 60, t, false);
    expect(model.entries.map((e) => e.agentId)).toEqual(["b:doer", "b:reviewer", "a:doer"]);
    expect(t.drawn()).toBe(2);
  });

  it("shows a ring for a tool call and for a wait, and none while thinking", () => {
    const model = new SceneModel();
    const t = targets();
    model.sync(
      place([
        agent("a", "doer", { state: "tool" }),
        agent("b", "doer", { state: "waiting" }),
        agent("c", "doer"),
      ]),
    );
    run(model, t, 1);
    expect(t.rings.count).toBe(2);
  });

  it("sends work from doer to reviewer while the reviewer checks it", () => {
    const model = new SceneModel();
    const t = targets();
    model.sync(
      place([
        agent("a", "doer", { state: "waiting" }),
        agent("a", "reviewer", { state: "thinking" }),
      ]),
    );
    run(model, t, 1);
    expect(t.packets.count).toBe(1);
    const doer = model.entries[0];
    const reviewer = model.entries[1];
    const packet = positionOf(t.packets, 0);
    expect(packet.x).toBeGreaterThanOrEqual(Math.min(doer?.x ?? 0, reviewer?.x ?? 0) - 1e-6);
    expect(packet.x).toBeLessThanOrEqual(Math.max(doer?.x ?? 0, reviewer?.x ?? 0) + 1e-6);

    // Nothing flows while both just wait.
    model.sync(
      place([
        agent("a", "doer", { state: "waiting" }),
        agent("a", "reviewer", { state: "waiting" }),
      ]),
    );
    run(model, t, 0.1);
    expect(t.packets.count).toBe(0);
  });

  it("holds still with reduced motion and stops asking for frames", () => {
    const model = new SceneModel();
    const t = targets();
    model.sync(place([agent("a", "doer"), agent("a", "reviewer", { state: "thinking" })]));
    const busy = model.step(0, 1 / 60, t, true);
    expect(model.entries.map((e) => e.scale)).toEqual([1, 1]);
    expect(t.packets.count).toBe(0);
    const y = positionOf(t.agents, 0).y;
    model.step(0.5, 1 / 60, t, true);
    expect(positionOf(t.agents, 0).y).toBe(y);
    expect(busy).toBe(false);
  });

  it("asks for frames only while something moves", () => {
    const model = new SceneModel();
    const t = targets();
    model.sync(place([agent("a", "doer", { state: "tool" })]));
    expect(run(model, t, 1)).toBe(true);
    // Settled and waiting for the person: nothing moves, so drawing stops.
    model.sync(place([agent("a", "doer", { state: "waiting" })]));
    expect(run(model, t, 1)).toBe(false);
    // A newcomer fading in needs frames even though it only waits.
    model.sync(
      place([
        agent("a", "doer", { state: "waiting" }),
        agent("a", "reviewer", { state: "waiting" }),
      ]),
    );
    expect(model.step(2, 1 / 60, t, false)).toBe(true);
  });

  it("draws the tool ring dark on a light page and light on a dark one", () => {
    const model = new SceneModel();
    const t = targets();
    model.sync(place([agent("a", "doer", { state: "tool" })]));
    run(model, t, 0.1);
    const light = new Color();
    t.rings.getColorAt(0, light);
    model.dark = true;
    run(model, t, 0.1);
    const dark = new Color();
    t.rings.getColorAt(0, dark);
    expect(light.getHexString()).toBe(COLORS.toolOnLight.slice(1));
    expect(dark.getHexString()).toBe(COLORS.toolOnDark.slice(1));
  });

  it("draws no more agents than the meshes can hold", () => {
    const model = new SceneModel();
    const t = targets(4);
    const ids = Array.from({ length: 5 }, (_, i) => `t${i}`);
    model.sync(place(ids.flatMap((id) => [agent(id, "doer"), agent(id, "reviewer")])));
    run(model, t, 0.5);
    expect(t.agents.count).toBe(4);
    expect(t.platforms.count).toBe(4);
    expect(t.drawn()).toBeLessThanOrEqual(8);
  });

  it("moves 50 agents in well under a frame's time", () => {
    const model = new SceneModel();
    const t = targets(128);
    const ids = Array.from({ length: 25 }, (_, i) => `t${i}`);
    const states: AgentLive["state"][] = ["thinking", "tool", "waiting"];
    model.sync(
      place(
        ids.flatMap((id, i) => [
          agent(id, "doer", { state: states[i % 3] ?? "thinking" }),
          agent(id, "reviewer", { state: states[(i + 1) % 3] ?? "thinking" }),
        ]),
      ),
    );
    run(model, t, 1); // warm up
    const frames = 600;
    const start = performance.now();
    for (let f = 0; f < frames; f++) model.step(1 + f / 60, 1 / 60, t, false);
    const perFrame = (performance.now() - start) / frames;
    console.log(`scene step: ${perFrame.toFixed(4)} ms a frame for 50 agents`);
    expect(t.agents.count).toBe(50);
    // A 60 fps frame lasts 16.7 ms; the scene update must leave nearly all of it for drawing.
    expect(perFrame).toBeLessThan(1);
  });
});
