// @vitest-environment jsdom
import { type RootState, useThree } from "@react-three/fiber";
import ReactThreeTestRenderer from "@react-three/test-renderer";
import { StrictMode } from "react";
import { type InstancedMesh, type LineSegments, Matrix4, Vector3 } from "three";
import { describe, expect, it, vi } from "vitest";
import { type AgentSceneProps, SceneContents } from "./AgentScene";
import { agentFixture as agent } from "./fixtures";
import { layout } from "./layout";

function props(patch: Partial<AgentSceneProps> = {}): AgentSceneProps {
  const agents = [
    agent("a", "doer", { state: "tool" }),
    agent("a", "reviewer"),
    agent("b", "doer"),
  ];
  const labels = new Map<string, HTMLElement>();
  for (const a of agents) labels.set(a.agentId, document.createElement("div"));
  return {
    layout: layout(
      agents,
      new Map([
        ["a", 0],
        ["b", 1],
      ]),
    ),
    labels: { current: labels },
    labelKey: agents.map((a) => a.agentId).join(" "),
    reducedMotion: false,
    dark: false,
    onHover: vi.fn(),
    onPick: vi.fn(),
    ...patch,
  };
}

/** Hands the test the canvas state: camera, canvas element and frame requests. */
function Probe({ out }: { out: { get?: () => RootState } }) {
  out.get = useThree((s) => s.get);
  return null;
}

async function mount(p: AgentSceneProps) {
  const probe: { get?: () => RootState } = {};
  const renderer = await ReactThreeTestRenderer.create(
    <StrictMode>
      <SceneContents {...p} />
      <Probe out={probe} />
    </StrictMode>,
    // As in the app, so a frame request is counted rather than ignored.
    { frameloop: "demand" },
  );
  await ReactThreeTestRenderer.act(async () => renderer.advanceFrames(60, 1 / 60));
  const agentsNode = renderer.scene.findByProps({ name: "agents" });
  // The grid is line segments too; the links are the plain kind.
  const lines = renderer.scene.findAll(
    (n) => (n.instance as LineSegments).type === "LineSegments",
  )[0];
  const get = () => {
    if (!probe.get) throw new Error("no canvas state");
    return probe.get();
  };
  return {
    renderer,
    get,
    agentsNode,
    agents: agentsNode.instance as InstancedMesh,
    lines: lines?.instance as LineSegments,
  };
}

describe("SceneContents", () => {
  it("draws every agent with its own colour, one platform per task and one link", async () => {
    const { renderer, agents, lines } = await mount(props());
    expect(agents.count).toBe(3);
    // The colour buffer exists from the first frame, so the shader is built to use it.
    expect(agents.instanceColor?.count).toBe(agents.instanceMatrix.count);
    const meshes = renderer.scene.findAll(
      (n) => (n.instance as InstancedMesh).isInstancedMesh === true,
    );
    const counts = meshes.map((m) => (m.instance as InstancedMesh).count).sort((a, b) => a - b);
    // Platforms 2, agents 3, one tool ring, and one packet of work flowing to the reviewer.
    expect(counts).toEqual([1, 1, 2, 3]);
    expect(lines.geometry.drawRange.count).toBe(2);
    expect(lines.geometry.getAttribute("position").count).toBeGreaterThan(0);
  });

  it("moves each label over its own agent, using the camera as it is now", async () => {
    const p = props();
    const { get, agents } = await mount(p);
    const { camera, size } = get();
    const ids = ["a:doer", "a:reviewer", "b:doer"];
    for (const [i, id] of ids.entries()) {
      const el = p.labels.current.get(id);
      expect(el?.style.opacity).toBe("1");
      const match = /^translate3d\((-?[\d.]+)px, (-?[\d.]+)px/.exec(el?.style.transform ?? "");
      const m = new Matrix4();
      agents.getMatrixAt(i, m);
      const at = new Vector3().setFromMatrixPosition(m);
      at.y += 0.5;
      at.project(camera);
      expect(Number(match?.[1])).toBeCloseTo(((at.x + 1) / 2) * size.width, 0);
      expect(Number(match?.[2])).toBeCloseTo(((1 - at.y) / 2) * size.height, 0);
    }
  });

  it("zooms with the wheel and keeps labels on agents in the frame the camera moves", async () => {
    const p = props();
    const { renderer, get, agents } = await mount(p);
    const { camera, gl, size } = get();
    const before = camera.position.length();
    gl.domElement.dispatchEvent(new WheelEvent("wheel", { deltaY: -800, cancelable: true }));
    await ReactThreeTestRenderer.act(async () => renderer.advanceFrames(1, 1 / 60));
    expect(camera.position.length()).toBeLessThan(before - 0.2);
    camera.updateMatrixWorld();
    const m = new Matrix4();
    agents.getMatrixAt(0, m);
    const at = new Vector3().setFromMatrixPosition(m);
    at.y += 0.5;
    at.project(camera);
    const match = /^translate3d\((-?[\d.]+)px/.exec(
      p.labels.current.get("a:doer")?.style.transform ?? "",
    );
    expect(Number(match?.[1])).toBeCloseTo(((at.x + 1) / 2) * size.width, 0);
  });

  it("places labels with the camera as it is after this frame's reframing", async () => {
    const p = props();
    const { renderer, get } = await mount(p);
    // Many more tasks make the camera pull back; the label must follow in the same frame.
    const ids = Array.from({ length: 120 }, (_, i) => `t${i}`);
    const many = [agent("a", "doer"), ...ids.map((id) => agent(id, "doer"))];
    const order = new Map([["a", -1], ...ids.map((id, i): [string, number] => [id, i])]);
    await ReactThreeTestRenderer.act(async () => {
      await renderer.update(
        <StrictMode>
          <SceneContents {...p} layout={layout(many, order)} />
        </StrictMode>,
      );
    });
    const { camera, size } = get();
    const before = camera.position.length();
    await ReactThreeTestRenderer.act(async () => renderer.advanceFrames(1, 1 / 60));
    expect(camera.position.length()).toBeGreaterThan(before + 0.5);
    camera.updateMatrixWorld();
    // More agents mean bigger meshes, so read the one drawn now.
    const agents = renderer.scene.findByProps({ name: "agents" }).instance as InstancedMesh;
    const m = new Matrix4();
    agents.getMatrixAt(0, m);
    const at = new Vector3().setFromMatrixPosition(m);
    at.y += 0.5;
    at.project(camera);
    const label = p.labels.current.get("a:doer")?.style.transform ?? "";
    const match = /^translate3d\((-?[\d.]+)px, (-?[\d.]+)px/.exec(label);
    expect(Number(match?.[1])).toBeCloseTo(((at.x + 1) / 2) * size.width, 0);
    expect(Number(match?.[2])).toBeCloseTo(((1 - at.y) / 2) * size.height, 0);
  });

  it("stops asking for frames once nothing moves", async () => {
    const waiting = [
      agent("a", "doer", { state: "waiting" }),
      agent("a", "reviewer", { state: "waiting" }),
    ];
    const p = props({ layout: layout(waiting, new Map([["a", 0]])) });
    const { renderer, get } = await mount(p);
    // Let the fade-in and the camera framing finish.
    await ReactThreeTestRenderer.act(async () => renderer.advanceFrames(600, 1 / 60));
    get().internal.frames = 0;
    await ReactThreeTestRenderer.act(async () => renderer.advanceFrames(1, 1 / 60));
    expect(get().internal.frames).toBe(0);

    // A thinking agent keeps the scene drawing.
    const { renderer: busy, get: getBusy } = await mount(props());
    getBusy().internal.frames = 0;
    await ReactThreeTestRenderer.act(async () => busy.advanceFrames(1, 1 / 60));
    expect(getBusy().internal.frames).toBeGreaterThan(0);
  });

  it("settles even when the tasks would need the camera past its limit", async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `t${i}`);
    const many = ids.map((id) => agent(id, "doer", { state: "waiting" }));
    const p = props({ layout: layout(many, new Map(ids.map((id, i) => [id, i]))) });
    const { renderer, get } = await mount(p);
    await ReactThreeTestRenderer.act(async () => renderer.advanceFrames(900, 1 / 60));
    expect(get().camera.position.length()).toBeLessThanOrEqual(90 + 1e-6);
    get().internal.frames = 0;
    await ReactThreeTestRenderer.act(async () => renderer.advanceFrames(1, 1 / 60));
    expect(get().internal.frames).toBe(0);
  });

  it("opens a task on a click but not at the end of a drag", async () => {
    const p = props();
    const { renderer, agentsNode } = await mount(p);
    await renderer.fireEvent(agentsNode, "onClick", {
      instanceId: 2,
      delta: 0,
      stopPropagation() {},
    });
    expect(p.onPick).toHaveBeenCalledWith("b");
    await renderer.fireEvent(agentsNode, "onClick", {
      instanceId: 0,
      delta: 20,
      stopPropagation() {},
    });
    expect(p.onPick).toHaveBeenCalledTimes(1);
    await renderer.fireEvent(agentsNode, "onPointerMove", { instanceId: 1, stopPropagation() {} });
    expect(p.onHover).toHaveBeenLastCalledWith("a:reviewer");
  });

  it("grows its meshes when more agents arrive and never shrinks them", async () => {
    const p = props();
    const { renderer } = await mount(p);
    const ids = Array.from({ length: 40 }, (_, i) => `t${i}`);
    const many = ids.flatMap((id) => [agent(id, "doer"), agent(id, "reviewer")]);
    const order = new Map(ids.map((id, i) => [id, i]));
    await ReactThreeTestRenderer.act(async () => {
      await renderer.update(
        <StrictMode>
          <SceneContents {...p} layout={layout(many, order)} />
        </StrictMode>,
      );
    });
    await ReactThreeTestRenderer.act(async () => renderer.advanceFrames(60, 1 / 60));
    let agents = renderer.scene.findByProps({ name: "agents" }).instance as InstancedMesh;
    expect(agents.instanceMatrix.count).toBe(256);
    expect(agents.count).toBe(80);
    await ReactThreeTestRenderer.act(async () => {
      await renderer.update(
        <StrictMode>
          <SceneContents {...p} />
        </StrictMode>,
      );
    });
    await ReactThreeTestRenderer.act(async () => renderer.advanceFrames(120, 1 / 60));
    agents = renderer.scene.findByProps({ name: "agents" }).instance as InstancedMesh;
    expect(agents.instanceMatrix.count).toBe(256);
    expect(agents.count).toBe(3);
  });
});
