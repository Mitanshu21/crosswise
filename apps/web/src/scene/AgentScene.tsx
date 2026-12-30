import { Canvas, type ThreeEvent, useFrame, useThree } from "@react-three/fiber";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  BufferAttribute,
  type BufferGeometry,
  type Camera,
  DynamicDrawUsage,
  InstancedBufferAttribute,
  type InstancedMesh,
  Vector3,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { Layout } from "./layout";
import { SceneModel, type Targets } from "./model";

export interface AgentSceneProps {
  layout: Layout;
  /** Label elements by agent id; the scene moves them to follow their agent. */
  labels: RefObject<Map<string, HTMLElement>>;
  /** Changes whenever the set of labelled agents does, so the scene places new labels. */
  labelKey: string;
  reducedMotion: boolean;
  dark: boolean;
  onHover: (agentId: string | undefined) => void;
  onPick: (taskId: string) => void;
}

/** The live 3D view: one platform per task, one sphere per agent, work flowing between them. */
export default function AgentScene(props: AgentSceneProps) {
  return (
    <Canvas
      frameloop="demand"
      dpr={[1, 2]}
      camera={{ position: [0, 9, 12], fov: 42, near: 0.1, far: 400 }}
      gl={{ antialias: true, alpha: true, powerPreference: "high-performance" }}
      aria-hidden
    >
      <SceneContents {...props} />
    </Canvas>
  );
}

/** Everything inside the canvas, apart so tests can render it without WebGL. */
export function SceneContents(props: AgentSceneProps) {
  // Set by the agents each frame; the camera only turns by itself while something moves.
  const animating = useRef(false);
  return (
    <>
      <hemisphereLight args={["#ffffff", "#52525b", 1.4]} />
      <directionalLight position={[6, 12, 8]} intensity={1.6} />
      <gridHelper
        args={[80, 40, "#a1a1aa", "#a1a1aa"]}
        material-transparent
        material-opacity={0.12}
        material-depthWrite={false}
      />
      <Controls {...props} animating={animating} />
      <Agents {...props} animating={animating} />
    </>
  );
}

type Inner = AgentSceneProps & { animating: RefObject<boolean> };

const capacityFor = (n: number) => 2 ** Math.ceil(Math.log2(Math.max(64, n * 2)));

/** Gives an instanced mesh its colour buffer before its first frame, so the shader uses it. */
function useInstanceColors(ref: RefObject<InstancedMesh | null>, capacity: number) {
  useLayoutEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    mesh.instanceColor = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    mesh.instanceColor.setUsage(DynamicDrawUsage);
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    mesh.count = 0;
  }, [ref, capacity]);
}

/** Pointer travel, in pixels, past which a press counts as a drag and not a click. */
const DRAG_PX = 4;

function Agents({
  layout,
  labels,
  labelKey,
  reducedMotion,
  dark,
  onHover,
  onPick,
  animating,
}: Inner) {
  const model = useMemo(() => new SceneModel(), []);
  const invalidate = useThree((s) => s.invalidate);
  // Only ever grows, so meshes aren't rebuilt as agents come and go around a boundary.
  const capacityRef = useRef(0);
  capacityRef.current = Math.max(capacityRef.current, capacityFor(layout.placements.length));
  const capacity = capacityRef.current;
  const agents = useRef<InstancedMesh>(null);
  const rings = useRef<InstancedMesh>(null);
  const platforms = useRef<InstancedMesh>(null);
  const packets = useRef<InstancedMesh>(null);
  const links = useRef<BufferGeometry>(null);
  useInstanceColors(agents, capacity);
  useInstanceColors(rings, capacity);
  useInstanceColors(platforms, capacity);
  useInstanceColors(packets, capacity);

  const linkBuffers = useMemo(() => {
    const position = new BufferAttribute(new Float32Array(capacity * 6), 3);
    const color = new BufferAttribute(new Float32Array(capacity * 6), 3);
    position.setUsage(DynamicDrawUsage);
    color.setUsage(DynamicDrawUsage);
    return { position, color };
  }, [capacity]);

  useEffect(() => {
    model.sync(layout);
    invalidate();
  }, [model, layout, invalidate]);

  useEffect(() => {
    model.dark = dark;
    invalidate();
  }, [model, dark, invalidate]);

  // New labels start hidden; draw a frame so they move to their agents even when idle.
  useEffect(() => {
    if (labelKey) invalidate();
  }, [labelKey, invalidate]);

  const targets = useRef<Targets | null>(null);
  const projected = useMemo(() => new Vector3(), []);
  useFrame((state, delta) => {
    const a = agents.current;
    const r = rings.current;
    const p = platforms.current;
    const k = packets.current;
    const l = links.current;
    if (!a || !r || !p || !k || !l) return;
    let t = targets.current;
    if (
      !t ||
      t.agents !== a ||
      t.rings !== r ||
      t.platforms !== p ||
      t.packets !== k ||
      t.links.position !== linkBuffers.position
    ) {
      t = {
        agents: a,
        rings: r,
        platforms: p,
        packets: k,
        links: {
          position: linkBuffers.position,
          color: linkBuffers.color,
          setDrawRange: (start, count) => l.setDrawRange(start, count),
        },
      };
      targets.current = t;
    }
    const busy = model.step(state.clock.elapsedTime, Math.min(delta, 0.1), t, reducedMotion);
    animating.current = busy;
    // The agents moved, so the cached bounds that hover tests use are stale.
    a.boundingSphere = null;

    // The controls may have moved the camera this frame; project with where it is now.
    state.camera.updateMatrixWorld();
    const { width, height } = state.size;
    const map = labels.current;
    for (const entry of model.entries) {
      const el = map.get(entry.agentId);
      if (!el) continue;
      projected.set(entry.x, entry.y + 0.5, entry.z).project(state.camera);
      const visible = projected.z < 1 && entry.scale > 0.05;
      el.style.opacity = visible ? String(Math.min(1, entry.scale)) : "0";
      if (!visible) continue;
      const x = ((projected.x + 1) / 2) * width;
      const y = ((1 - projected.y) / 2) * height;
      el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -100%)`;
    }
    if (busy) invalidate();
  });

  const pointer = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    onHover(e.instanceId === undefined ? undefined : model.agentAt(e.instanceId)?.agentId);
  };
  const click = (e: ThreeEvent<MouseEvent>) => {
    e.stopPropagation();
    if (e.delta > DRAG_PX) return;
    const entry = e.instanceId === undefined ? undefined : model.agentAt(e.instanceId);
    if (entry) onPick(entry.taskId);
  };

  return (
    <>
      <instancedMesh
        key={`platforms-${capacity}`}
        ref={platforms}
        args={[undefined, undefined, capacity]}
        frustumCulled={false}
        raycast={() => null}
      >
        <cylinderGeometry args={[1.45, 1.45, 0.05, 48]} />
        <meshStandardMaterial transparent opacity={0.28} roughness={0.9} depthWrite={false} />
      </instancedMesh>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a 3D mesh, not a DOM element; the list beside the canvas offers the same actions. */}
      <instancedMesh
        key={`agents-${capacity}`}
        ref={agents}
        name="agents"
        args={[undefined, undefined, capacity]}
        frustumCulled={false}
        onPointerMove={pointer}
        onPointerOut={() => onHover(undefined)}
        onClick={click}
      >
        <sphereGeometry args={[0.32, 32, 24]} />
        <meshStandardMaterial roughness={0.35} metalness={0.1} />
      </instancedMesh>
      <instancedMesh
        key={`rings-${capacity}`}
        ref={rings}
        args={[undefined, undefined, capacity]}
        frustumCulled={false}
        raycast={() => null}
      >
        <torusGeometry args={[0.5, 0.03, 12, 48]} />
        <meshBasicMaterial toneMapped={false} />
      </instancedMesh>
      <instancedMesh
        key={`packets-${capacity}`}
        ref={packets}
        args={[undefined, undefined, capacity]}
        frustumCulled={false}
        raycast={() => null}
      >
        <sphereGeometry args={[0.09, 16, 12]} />
        <meshBasicMaterial toneMapped={false} />
      </instancedMesh>
      <lineSegments key={`links-${capacity}`} frustumCulled={false} raycast={() => null}>
        <bufferGeometry ref={links}>
          <primitive attach="attributes-position" object={linkBuffers.position} />
          <primitive attach="attributes-color" object={linkBuffers.color} />
        </bufferGeometry>
        <lineBasicMaterial vertexColors transparent opacity={0.75} toneMapped={false} />
      </lineSegments>
    </>
  );
}

/** Orbit, zoom and pan, plus framing that keeps every task in view as tasks come and go. */
function Controls({ layout, reducedMotion, animating }: Inner) {
  const camera = useThree((s) => s.camera);
  const element = useThree((s) => s.gl.domElement);
  const invalidate = useThree((s) => s.invalidate);
  const fit = useRef({ distance: 0, active: false, touched: false, rotate: false });
  const offset = useMemo(() => new Vector3(), []);
  const controls = useOrbitControls(camera, element, {
    onStart: () => {
      fit.current.touched = true;
      fit.current.active = false;
    },
    onChange: () => invalidate(),
  });

  useEffect(() => {
    fit.current.rotate = !reducedMotion && layout.placements.length > 0;
    // Never past what the controls allow, or the two would pull against each other forever.
    fit.current.distance = Math.min(controls.maxDistance, Math.max(10, layout.extent * 2.1 + 7));
    fit.current.active = true;
    invalidate();
  }, [controls, layout, reducedMotion, invalidate]);

  useFrame((_, delta) => {
    const f = fit.current;
    const dt = Math.min(delta, 0.1);
    // Turning slowly while agents work; it stops once the scene is still or the person steers.
    controls.autoRotate = f.rotate && !f.touched && animating.current;
    let moved = controls.update(dt);
    if (f.active) {
      offset.copy(camera.position).sub(controls.target);
      const current = offset.length();
      // After the person zooms, only pull back when something would fall out of view.
      if (f.touched && f.distance <= current) f.active = false;
      const next = !f.active
        ? current
        : reducedMotion
          ? f.distance
          : current + (f.distance - current) * (1 - Math.exp(-dt * 3));
      if (Math.abs(f.distance - next) < 0.01) f.active = false;
      if (next !== current) {
        camera.position.copy(controls.target).add(offset.setLength(next));
        moved = true;
      }
    }
    if (moved) invalidate();
    // Runs before the agents' step (priority 0), which places labels with this camera.
  }, -1);
  return null;
}

/**
 * Orbit controls tied to the canvas for as long as the component is mounted. They connect in
 * an effect, not the constructor, so StrictMode's unmount and remount leaves them working.
 */
export function useOrbitControls(
  camera: Camera,
  element: HTMLElement,
  handlers: { onStart: () => void; onChange: () => void },
): OrbitControls {
  const controls = useMemo(() => {
    const c = new OrbitControls(camera);
    c.enableDamping = true;
    c.dampingFactor = 0.08;
    c.minDistance = 4;
    c.maxDistance = 90;
    c.maxPolarAngle = Math.PI * 0.46;
    c.autoRotateSpeed = 0.35;
    return c;
  }, [camera]);
  const latest = useRef(handlers);
  latest.current = handlers;
  useEffect(() => {
    const onStart = () => latest.current.onStart();
    const onChange = () => latest.current.onChange();
    controls.connect(element);
    controls.addEventListener("start", onStart);
    controls.addEventListener("change", onChange);
    return () => {
      controls.removeEventListener("start", onStart);
      controls.removeEventListener("change", onChange);
      controls.disconnect();
    };
  }, [controls, element]);
  return controls;
}
