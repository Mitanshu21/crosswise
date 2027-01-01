import { Canvas, type ThreeEvent, useFrame, useThree } from "@react-three/fiber";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  BoxGeometry,
  BufferGeometry,
  type Camera,
  CapsuleGeometry,
  Float32BufferAttribute,
  type Group,
  type Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  type OrthographicCamera,
  SphereGeometry,
  Vector3,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { Vendor } from "../types";
import type { Desk, Lamp, Office } from "./office";
import type { Floor, Spot } from "./officeLayout";

export interface OfficeSceneProps {
  office: Office;
  floor: Floor;
  reducedMotion: boolean;
  dark: boolean;
  /** Signs and notes by key ("desk:", "note:" or "rest:" and the task id); the scene moves them. */
  anchors: RefObject<Map<string, HTMLElement>>;
  /** Changes whenever the set of signs does, so the scene places new ones. */
  anchorKey: string;
  onSelect: (taskId: string) => void;
}

export const COLORS = { anthropic: "#e57f4f", openai: "#3fbf86" } as const;
const LAMP = { pass: "#4ade80", fail: "#f87171", run: "#fbbf24" } as const;
const THEME = {
  dark: {
    floor: "#141417",
    grid: "#232327",
    wall: "#19191c",
    wallSide: "#151518",
    desk: "#3f3f46",
    leg: "#27272a",
    screen: "#111113",
    chair: "#2f2f35",
    couch: "#3f3f46",
    pot: "#52525b",
    board: "#d4d4d8",
    window: "#0b1220",
  },
  light: {
    floor: "#f4f4f5",
    grid: "#e4e4e7",
    wall: "#fafafa",
    wallSide: "#f1f1f3",
    desk: "#d4d4d8",
    leg: "#a1a1aa",
    screen: "#27272a",
    chair: "#a1a1aa",
    couch: "#d4d4d8",
    pot: "#a1a1aa",
    board: "#ffffff",
    window: "#cfe3f5",
  },
} as const;
type Theme = (typeof THEME)[keyof typeof THEME];

// Shared geometry: every box is the unit cube scaled, every person the same few shapes.
const BOX = new BoxGeometry(1, 1, 1);
const BODY = new CapsuleGeometry(0.19, 0.26, 6, 16);
const LIMB = new CapsuleGeometry(0.065, 0.24, 4, 8);
const HEAD = new SphereGeometry(0.21, 24, 16);
const BALL = new SphereGeometry(1, 16, 12);
const materials = new Map<string, MeshStandardMaterial>();
/** One material per colour, shared by every mesh that uses it. */
function paint(color: string, glow = false): MeshStandardMaterial {
  const key = `${color}${glow ? "!" : ""}`;
  let m = materials.get(key);
  if (!m) {
    m = new MeshStandardMaterial({
      color,
      roughness: 0.8,
      ...(glow ? { emissive: color, emissiveIntensity: 0.9 } : {}),
    });
    materials.set(key, m);
  }
  return m;
}
const VISOR = paint("#0c0c0e");
const PAPER = paint("#f4f4f5");
const halos = new Map<string, MeshBasicMaterial>();
function halo(color: string): MeshBasicMaterial {
  let m = halos.get(color);
  if (!m) {
    m = new MeshBasicMaterial({ color, transparent: true, opacity: 0.22, depthWrite: false });
    halos.set(color, m);
  }
  return m;
}
const shade = (hex: string, f: number) => {
  const n = Number.parseInt(hex.slice(1), 16);
  const c = (s: number) => Math.min(255, Math.round(((n >> s) & 255) * f));
  return `#${((c(16) << 16) | (c(8) << 8) | c(0)).toString(16).padStart(6, "0")}`;
};

/** The live office: one desk per running task, little people at work. */
export default function OfficeScene(props: OfficeSceneProps) {
  return (
    <Canvas
      orthographic
      frameloop="demand"
      dpr={[1, 2]}
      camera={{ position: [30, 31, 30], zoom: 40, near: 0.1, far: 300 }}
      gl={{ antialias: true, alpha: true, powerPreference: "high-performance" }}
      aria-hidden
    >
      <OfficeContents {...props} />
    </Canvas>
  );
}

/** Everything inside the canvas, apart so tests can render it without WebGL. */
export function OfficeContents(props: OfficeSceneProps) {
  const theme = props.dark ? THEME.dark : THEME.light;
  const { office, floor, onSelect } = props;
  const points = useMemo(() => anchorPoints(office, floor), [office, floor]);
  // Only people at desks move; the couch is still, so a resting office draws no frames.
  const animate = !props.reducedMotion && office.desks.length > 0;
  useEffect(() => pointerOff, []);
  return (
    <>
      <hemisphereLight args={["#ffffff", "#3f3f46", props.dark ? 1.5 : 2]} />
      <directionalLight position={[8, 14, 5]} intensity={props.dark ? 1.4 : 1.8} />
      <Room floor={floor} theme={theme} />
      {floor.desks.map((spot, i) => {
        const desk = office.desks[i];
        return (
          <DeskPod
            key={desk?.taskId ?? `empty-${i}`}
            spot={spot}
            desk={desk}
            theme={theme}
            reducedMotion={props.reducedMotion}
            onSelect={onSelect}
          />
        );
      })}
      <Lounge floor={floor} office={office} theme={theme} onSelect={onSelect} />
      <Framing floor={floor} />
      <Ticker on={animate} />
      <Anchors points={points} anchors={props.anchors} anchorKey={props.anchorKey} />
    </>
  );
}

/** Where each sign and note floats, in world units. */
export function anchorPoints(office: Office, floor: Floor): Map<string, Vector3> {
  const points = new Map<string, Vector3>();
  office.desks.forEach((desk, i) => {
    const spot = floor.desks[i];
    if (!spot) return;
    points.set(`desk:${desk.taskId}`, new Vector3(spot.x + 0.8, 2.35, spot.z + 0.45));
    points.set(
      `note:${desk.taskId}`,
      desk.checker
        ? new Vector3(spot.x + 1.95, 1.45, spot.z + 0.95)
        : new Vector3(spot.x + 0.8, 1.55, spot.z + 0.15),
    );
  });
  office.resting.forEach((rest, i) => {
    const seat = seatAt(floor.couch, i, office.resting.length);
    points.set(`rest:${rest.taskId}`, new Vector3(seat.x, 1.9, seat.z));
  });
  return points;
}

/** Draws about 30 frames a second while someone moves, and none while the office is still. */
function Ticker({ on }: { on: boolean }) {
  const invalidate = useThree((s) => s.invalidate);
  useEffect(() => {
    if (!on) return;
    const tick = () => {
      if (document.visibilityState === "visible") invalidate();
    };
    const timer = setInterval(tick, 33);
    return () => clearInterval(timer);
  }, [on, invalidate]);
  return null;
}

function Anchors({
  points,
  anchors,
  anchorKey,
}: {
  points: Map<string, Vector3>;
  anchors: RefObject<Map<string, HTMLElement>>;
  anchorKey: string;
}) {
  const invalidate = useThree((s) => s.invalidate);
  // New signs start hidden; draw a frame so they move into place even when nothing moves.
  // biome-ignore lint/correctness/useExhaustiveDependencies: anchorKey and points are the triggers
  useEffect(() => invalidate(), [anchorKey, points, invalidate]);
  const p = useMemo(() => new Vector3(), []);
  useFrame((state) => {
    state.camera.updateMatrixWorld();
    const { width, height } = state.size;
    for (const [key, el] of anchors.current) {
      const at = points.get(key);
      if (!at) {
        el.style.opacity = "0";
        continue;
      }
      p.copy(at).project(state.camera);
      el.style.opacity = "1";
      el.style.transform = `translate3d(${(((p.x + 1) / 2) * width).toFixed(1)}px, ${(((1 - p.y) / 2) * height).toFixed(1)}px, 0)`;
    }
    // Priority 0, after the framing's -1: a positive priority would stop R3F drawing frames.
  });
  return null;
}

function Block({
  at,
  size,
  color,
  glow,
}: {
  at: [number, number, number];
  size: [number, number, number];
  color: string;
  glow?: boolean;
}) {
  return (
    <mesh
      geometry={BOX}
      material={paint(color, glow)}
      position={[at[0] + size[0] / 2, at[1] + size[1] / 2, at[2] + size[2] / 2]}
      scale={size}
    />
  );
}

function Room({ floor, theme }: { floor: Floor; theme: Theme }) {
  const w = floor.maxX - floor.minX;
  const d = floor.maxZ - floor.minZ;
  const grid = useMemo(() => {
    const pts: number[] = [];
    for (let x = Math.ceil(floor.minX); x <= floor.maxX; x++)
      pts.push(x, 0.005, floor.minZ, x, 0.005, floor.maxZ);
    for (let z = Math.ceil(floor.minZ); z <= floor.maxZ; z++)
      pts.push(floor.minX, 0.005, z, floor.maxX, 0.005, z);
    const g = new BufferGeometry();
    g.setAttribute("position", new Float32BufferAttribute(pts, 3));
    return g;
  }, [floor]);
  useEffect(() => () => grid.dispose(), [grid]);
  const h = 2.4;
  return (
    <group>
      <Block at={[floor.minX, -0.1, floor.minZ]} size={[w, 0.1, d]} color={theme.floor} />
      <lineSegments geometry={grid} raycast={() => null}>
        <lineBasicMaterial color={theme.grid} />
      </lineSegments>
      <Block
        at={[floor.minX - 0.1, -0.1, floor.minZ - 0.1]}
        size={[w + 0.1, h, 0.1]}
        color={theme.wall}
      />
      <Block at={[floor.minX - 0.1, -0.1, floor.minZ]} size={[0.1, h, d]} color={theme.wallSide} />
      {/* A whiteboard on the back wall and a window on the side one. */}
      <Block
        at={[floor.minX + 1, 1, floor.minZ - 0.02]}
        size={[2.2, 0.9, 0.04]}
        color={theme.board}
      />
      <Block
        at={[floor.minX + 1.25, 1.55, floor.minZ + 0.01]}
        size={[1.3, 0.05, 0.02]}
        color={COLORS.anthropic}
      />
      <Block
        at={[floor.minX + 1.25, 1.35, floor.minZ + 0.01]}
        size={[0.9, 0.05, 0.02]}
        color={COLORS.openai}
      />
      <Block
        at={[floor.minX - 0.02, 1, floor.minZ + 1.6]}
        size={[0.04, 0.9, 2.4]}
        color={theme.window}
      />
      <Plant at={{ x: floor.minX + 0.5, z: floor.minZ + 0.5 }} theme={theme} />
      <Plant at={{ x: floor.maxX - 0.6, z: floor.minZ + 0.5 }} theme={theme} />
      <Plant at={{ x: floor.minX + 0.5, z: floor.maxZ - 0.6 }} theme={theme} />
    </group>
  );
}

function Plant({ at, theme }: { at: Spot; theme: Theme }) {
  return (
    <group position={[at.x, 0, at.z]}>
      <Block at={[-0.18, 0, -0.18]} size={[0.36, 0.34, 0.36]} color={theme.pot} />
      <mesh geometry={BALL} material={paint("#15803d")} position={[0, 0.6, 0]} scale={0.3} />
      <mesh geometry={BALL} material={paint("#16a34a")} position={[0.14, 0.72, 0.08]} scale={0.2} />
    </group>
  );
}

const DRAG_PX = 4;
/** Picks the task on a click, not at the end of a drag that turned the office. */
function pick(onSelect: (id: string) => void, id: string) {
  return (e: ThreeEvent<MouseEvent>) => {
    e.stopPropagation();
    if (e.delta <= DRAG_PX) onSelect(id);
  };
}
const pointerOn = (e: ThreeEvent<PointerEvent>) => {
  e.stopPropagation();
  document.body.style.cursor = "pointer";
};
const pointerOff = () => {
  document.body.style.cursor = "";
};

function DeskPod({
  spot,
  desk,
  theme,
  reducedMotion,
  onSelect,
}: {
  spot: Spot;
  desk: Desk | undefined;
  theme: Theme;
  reducedMotion: boolean;
  onSelect: (id: string) => void;
}) {
  const screenGlow = desk ? COLORS[desk.worker] : undefined;
  const events = desk
    ? { onClick: pick(onSelect, desk.taskId), onPointerOver: pointerOn, onPointerOut: pointerOff }
    : {};
  return (
    <group
      name={desk ? `desk ${desk.taskId}` : "empty desk"}
      position={[spot.x, 0, spot.z]}
      {...events}
    >
      <Block at={[0, 0.7, 0]} size={[1.6, 0.06, 0.9]} color={theme.desk} />
      {(
        [
          [0.05, 0.05],
          [1.5, 0.05],
          [0.05, 0.8],
          [1.5, 0.8],
        ] as const
      ).map(([x, z]) => (
        <Block key={`${x},${z}`} at={[x, 0, z]} size={[0.05, 0.7, 0.05]} color={theme.leg} />
      ))}
      <Block at={[0.45, 0.92, 0.1]} size={[0.7, 0.46, 0.04]} color={theme.screen} />
      {screenGlow && (
        <>
          <Block at={[0.52, 1.24, 0.142]} size={[0.42, 0.035, 0.005]} color={screenGlow} glow />
          <Block at={[0.52, 1.16, 0.142]} size={[0.3, 0.035, 0.005]} color={screenGlow} glow />
          <Block at={[0.52, 1.08, 0.142]} size={[0.5, 0.035, 0.005]} color={screenGlow} glow />
        </>
      )}
      <Block at={[0.76, 0.76, 0.12]} size={[0.08, 0.16, 0.06]} color={theme.leg} />
      <Block at={[0.55, 0.38, 1.05]} size={[0.5, 0.06, 0.5]} color={theme.chair} />
      <Block at={[0.77, 0, 1.27]} size={[0.06, 0.38, 0.06]} color={theme.leg} />
      <TestLamp lamp={desk?.lamp} reducedMotion={reducedMotion} />
      {desk && (
        <>
          <Person
            vendor={desk.worker}
            pose={desk.phase === "waiting" ? "asking" : "typing"}
            at={[0.8, 0.44, 1.3]}
            facing={Math.PI}
            moving={!reducedMotion && desk.phase !== "testing"}
          />
          {desk.checker && (
            <Person
              vendor={desk.checker}
              pose="checking"
              at={[1.95, 0, 1]}
              facing={-Math.PI / 2}
              moving={!reducedMotion}
            />
          )}
          <Paper desk={desk} reducedMotion={reducedMotion} />
        </>
      )}
    </group>
  );
}

/** The light on the desk: green when the tests pass, red when they fail, amber while they run. */
function TestLamp({ lamp, reducedMotion }: { lamp: Lamp | undefined; reducedMotion: boolean }) {
  const ring = useRef<Mesh>(null);
  const color = lamp ? LAMP[lamp] : "#52525b";
  // Its own halo while it pulses, so one running lamp doesn't pulse every lamp of its colour.
  const pulse = useMemo(() => (lamp === "run" ? halo(color).clone() : undefined), [lamp, color]);
  useEffect(() => () => pulse?.dispose(), [pulse]);
  useFrame(({ clock }) => {
    const m = ring.current;
    if (!m || lamp !== "run" || reducedMotion) return;
    (m.material as MeshBasicMaterial).opacity =
      0.12 + 0.2 * (0.5 + 0.5 * Math.sin(clock.elapsedTime * 4.5));
  });
  return (
    <group position={[1.44, 0.82, 0.2]}>
      <Block at={[-0.08, -0.06, -0.08]} size={[0.16, 0.05, 0.16]} color="#3f3f46" />
      <mesh
        geometry={BALL}
        material={paint(color, Boolean(lamp))}
        position={[0, 0.06, 0]}
        scale={0.075}
      />
      {lamp && (
        <mesh
          ref={ring}
          geometry={BALL}
          material={pulse ?? halo(color)}
          position={[0, 0.06, 0]}
          scale={0.16}
          raycast={() => null}
        />
      )}
    </group>
  );
}

/** A sheet of paper that flies from the desk to the AI that came to check it. */
function Paper({ desk, reducedMotion }: { desk: Desk; reducedMotion: boolean }) {
  const ref = useRef<Mesh>(null);
  const had = useRef(desk.checker);
  const start = useRef<number | undefined>(undefined);
  // Flies when a checker arrives, not for one already there when the page opened.
  useEffect(() => {
    if (desk.checker && !had.current && !reducedMotion) start.current = -1;
    had.current = desk.checker;
  }, [desk.checker, reducedMotion]);
  useFrame(({ clock }) => {
    const m = ref.current;
    if (!m) return;
    if (start.current === -1) start.current = clock.elapsedTime;
    const t = start.current === undefined ? 1 : (clock.elapsedTime - start.current) / 1.2;
    m.visible = t < 1;
    if (t >= 1) {
      start.current = undefined;
      return;
    }
    m.position.set(0.8 + 1.15 * t, 1.2 + Math.sin(Math.PI * t) * 0.9, 0.5 + 0.5 * t);
    m.rotation.set(0, t * 4, 0.4);
  });
  return (
    <mesh
      ref={ref}
      geometry={BOX}
      material={PAPER}
      scale={[0.2, 0.01, 0.26]}
      visible={false}
      raycast={() => null}
    />
  );
}

type Pose = "typing" | "asking" | "checking" | "sitting" | "lying";

/** A small person in its AI's colour: body, head with a dark visor, arms and legs. */
function Person({
  vendor,
  pose,
  at,
  facing,
  moving,
}: {
  vendor: Vendor;
  pose: Pose;
  at: [number, number, number];
  facing: number;
  moving: boolean;
}) {
  const body = useRef<Group>(null);
  const seed = useMemo(() => Math.random() * 10, []);
  const color = COLORS[vendor];
  const skin = paint(color);
  const dark = paint(shade(color, 0.72));
  const light = paint(shade(color, 1.12));
  useFrame(({ clock }) => {
    const g = body.current;
    if (!g || !moving) return;
    const t = clock.elapsedTime + seed;
    if (pose === "typing") g.position.y = Math.abs(Math.sin(t * 9)) * 0.018;
    else if (pose === "checking") g.rotation.z = Math.sin(t * 1.6) * 0.05;
    else if (pose === "lying" || pose === "sitting") g.scale.y = 1 + Math.sin(t * 1.4) * 0.02;
  });
  const seated = pose === "typing" || pose === "asking" || pose === "sitting";
  if (pose === "lying") {
    return (
      <group name={`person ${vendor} ${pose}`} position={at} rotation={[0, facing, 0]}>
        <group ref={body}>
          <mesh
            geometry={BODY}
            material={skin}
            rotation={[0, 0, Math.PI / 2 - 0.15]}
            position={[0, 0.2, 0]}
          />
          <mesh geometry={HEAD} material={light} position={[0.45, 0.32, 0]} />
        </group>
      </group>
    );
  }
  return (
    <group name={`person ${vendor} ${pose}`} position={at} rotation={[0, facing, 0]}>
      {!seated && (
        <>
          <mesh geometry={LIMB} material={dark} position={[-0.08, 0.19, 0]} />
          <mesh geometry={LIMB} material={dark} position={[0.08, 0.19, 0]} />
        </>
      )}
      {seated && (
        <>
          <mesh
            geometry={LIMB}
            material={dark}
            position={[-0.08, 0.02, 0.14]}
            rotation={[Math.PI / 2, 0, 0]}
          />
          <mesh
            geometry={LIMB}
            material={dark}
            position={[0.08, 0.02, 0.14]}
            rotation={[Math.PI / 2, 0, 0]}
          />
        </>
      )}
      <group ref={body} position={[0, seated ? 0 : 0.38, 0]}>
        <mesh geometry={BODY} material={skin} position={[0, 0.32, 0]} />
        <mesh geometry={HEAD} material={light} position={[0, 0.78, 0]} />
        <mesh
          geometry={BOX}
          material={VISOR}
          position={[0, 0.8, 0.17]}
          scale={[0.26, 0.09, 0.08]}
        />
        {pose === "typing" && (
          <>
            <mesh
              geometry={LIMB}
              material={dark}
              position={[-0.17, 0.4, 0.16]}
              rotation={[Math.PI / 2.4, 0, 0]}
            />
            <mesh
              geometry={LIMB}
              material={dark}
              position={[0.17, 0.4, 0.16]}
              rotation={[Math.PI / 2.4, 0, 0]}
            />
          </>
        )}
        {pose === "asking" && (
          <mesh
            geometry={LIMB}
            material={dark}
            position={[0.22, 0.72, 0]}
            rotation={[0, 0, -0.25]}
          />
        )}
        {pose === "checking" && (
          <>
            <mesh
              geometry={LIMB}
              material={dark}
              position={[-0.15, 0.42, 0.13]}
              rotation={[Math.PI / 2.6, 0, 0.2]}
            />
            <mesh
              geometry={BOX}
              material={PAPER}
              position={[-0.08, 0.45, 0.28]}
              rotation={[-0.5, 0, 0]}
              scale={[0.2, 0.26, 0.02]}
            />
          </>
        )}
      </group>
    </group>
  );
}

export function seatAt(couch: Spot, i: number, n: number): Spot {
  return n <= 1 ? couch : { x: couch.x - 0.55 + (1.1 * i) / Math.max(1, n - 1), z: couch.z };
}

function Lounge({
  floor,
  office,
  theme,
  onSelect,
}: {
  floor: Floor;
  office: Office;
  theme: Theme;
  onSelect: (id: string) => void;
}) {
  const { couch } = floor;
  const n = office.resting.length;
  return (
    <group>
      <group position={[couch.x - 0.9, 0, couch.z - 0.4]}>
        <Block at={[0, 0, 0]} size={[1.8, 0.32, 0.8]} color={theme.couch} />
        <Block at={[0, 0.32, 0]} size={[1.8, 0.36, 0.18]} color={shade(theme.couch, 1.1)} />
        <Block at={[0, 0.32, 0]} size={[0.16, 0.2, 0.8]} color={shade(theme.couch, 1.1)} />
        <Block at={[1.64, 0.32, 0]} size={[0.16, 0.2, 0.8]} color={shade(theme.couch, 1.1)} />
      </group>
      {office.resting.map((rest, i) => {
        const seat = seatAt(couch, i, n);
        return (
          // biome-ignore lint/a11y/noStaticElementInteractions: a 3D group, not a DOM element; the sign above it is the button that does the same.
          <group
            key={rest.taskId}
            onClick={pick(onSelect, rest.taskId)}
            onPointerOver={pointerOn}
            onPointerOut={pointerOff}
          >
            <Person
              vendor={rest.vendor}
              pose={n === 1 ? "lying" : "sitting"}
              at={[seat.x, n === 1 ? 0.32 : 0.34, seat.z + 0.05]}
              facing={0}
              moving={false}
            />
          </group>
        );
      })}
    </group>
  );
}

/**
 * Looks at the office from the corner, like a dollhouse, and fits it to the canvas. Turning and
 * zooming are the person's; the framing follows new desks until they zoom.
 */
function Framing({ floor }: { floor: Floor }) {
  const camera = useThree((s) => s.camera) as OrthographicCamera;
  const element = useThree((s) => s.gl.domElement);
  const size = useThree((s) => s.size);
  const invalidate = useThree((s) => s.invalidate);
  const touched = useRef(false);
  const controls = useOrbitControls(camera, element, {
    onStart: () => {
      touched.current = true;
    },
    onChange: () => invalidate(),
  });
  useLayoutEffect(() => {
    const center = new Vector3((floor.minX + floor.maxX) / 2, 0.6, (floor.minZ + floor.maxZ) / 2);
    controls.target.copy(center);
    if (!touched.current) camera.position.copy(center).add(new Vector3(1, 1.05, 1).setLength(40));
    camera.lookAt(center);
    camera.updateMatrixWorld();
    if (!touched.current) camera.zoom = fitZoom(camera, floor, size.width, size.height);
    camera.updateProjectionMatrix();
    controls.update();
    invalidate();
  }, [camera, controls, floor, size.width, size.height, invalidate]);
  useFrame(() => {
    if (controls.update()) invalidate();
  }, -1);
  return null;
}

/** The zoom at which the floor, the walls and the signs above the desks all fit. */
export function fitZoom(camera: Camera, floor: Floor, width: number, height: number): number {
  const v = new Vector3();
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const x of [floor.minX, floor.maxX])
    for (const y of [0, 3.1])
      for (const z of [floor.minZ, floor.maxZ]) {
        v.set(x, y, z).applyMatrix4(camera.matrixWorldInverse);
        minX = Math.min(minX, v.x);
        maxX = Math.max(maxX, v.x);
        minY = Math.min(minY, v.y);
        maxY = Math.max(maxY, v.y);
      }
  return Math.max(8, Math.min(width / (maxX - minX), height / (maxY - minY)) * 0.96);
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
    c.dampingFactor = 0.1;
    c.minZoom = 8;
    c.maxZoom = 160;
    // Enough to turn the office and look around it, never under the floor or behind the walls.
    c.minPolarAngle = Math.PI * 0.2;
    c.maxPolarAngle = Math.PI * 0.4;
    c.minAzimuthAngle = Math.PI * 0.05;
    c.maxAzimuthAngle = Math.PI * 0.45;
    c.screenSpacePanning = true;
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
