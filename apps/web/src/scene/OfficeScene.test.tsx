// @vitest-environment jsdom
import { type RootState, useThree } from "@react-three/fiber";
import ReactThreeTestRenderer from "@react-three/test-renderer";
import { StrictMode } from "react";
import type { Object3D } from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { anchorPoints, OfficeContents, type OfficeSceneProps } from "./OfficeScene";
import type { Desk, Office } from "./office";
import { floorFor } from "./officeLayout";

const desk = (taskId: string, patch: Partial<Desk> = {}): Desk => ({
  taskId,
  title: `Task ${taskId}`,
  phase: "working",
  worker: "anthropic",
  reviewer: "openai",
  fixes: [],
  tokens: 1000,
  startedAt: 1,
  ...patch,
});

const busy: Office = {
  desks: [
    desk("a"),
    desk("b", { phase: "checking", checker: "openai", lamp: "pass" }),
    desk("c", { worker: "openai", reviewer: "anthropic", lamp: "run", phase: "testing" }),
  ],
  resting: [
    {
      taskId: "r",
      title: "Update the README",
      vendor: "openai",
      outcome: "done",
      finishedAt: 1,
      tokens: 10,
    },
  ],
};

function props(patch: Partial<OfficeSceneProps> = {}): OfficeSceneProps {
  const office = patch.office ?? busy;
  const anchors = new Map<string, HTMLElement>();
  for (const key of anchorPoints(office, floorFor(office.desks.length)).keys())
    anchors.set(key, document.createElement("div"));
  return {
    office,
    floor: floorFor(office.desks.length),
    reducedMotion: false,
    dark: true,
    anchors: { current: anchors },
    anchorKey: [...anchors.keys()].join(" "),
    onSelect: vi.fn(),
    ...patch,
  };
}

function Probe({ out }: { out: { get?: () => RootState } }) {
  out.get = useThree((s) => s.get);
  return null;
}

async function mount(p: OfficeSceneProps) {
  const probe: { get?: () => RootState } = {};
  const renderer = await ReactThreeTestRenderer.create(
    <StrictMode>
      <OfficeContents {...p} />
      <Probe out={probe} />
    </StrictMode>,
    {
      frameloop: "demand",
      width: 1000,
      height: 700,
      orthographic: true,
      camera: { position: [30, 31, 30], zoom: 40, near: 0.1, far: 300 },
    },
  );
  await ReactThreeTestRenderer.act(async () => renderer.advanceFrames(2, 1 / 30));
  const get = () => {
    if (!probe.get) throw new Error("no canvas state");
    return probe.get();
  };
  const named = (prefix: string) =>
    renderer.scene.findAll((n) => (n.instance as Object3D).name.startsWith(prefix));
  return { renderer, get, named };
}

afterEach(() => {
  vi.useRealTimers();
  document.body.style.cursor = "";
});

describe("OfficeScene", () => {
  it("draws a desk per task, its people, and empty desks up to three", async () => {
    const { named } = await mount(props());
    expect(named("desk ").map((n) => (n.instance as Object3D).name)).toEqual([
      "desk a",
      "desk b",
      "desk c",
    ]);
    // Three workers at desks, one checker beside desk b, one AI resting on the couch.
    expect(named("person anthropic typing")).toHaveLength(2);
    expect(named("person openai typing")).toHaveLength(1);
    expect(named("person openai checking")).toHaveLength(1);
    expect(named("person openai lying")).toHaveLength(1);

    const quiet = await mount(props({ office: { desks: [desk("a")], resting: [] } }));
    expect(quiet.named("desk ")).toHaveLength(1);
    expect(quiet.named("empty desk")).toHaveLength(2);
  });

  it("puts each sign over its desk and shows it", async () => {
    const p = props();
    await mount(p);
    const a = p.anchors.current.get("desk:a");
    const c = p.anchors.current.get("desk:c");
    expect(a?.style.opacity).toBe("1");
    expect(a?.style.transform).toMatch(/^translate3d\(/);
    const x = (el?: HTMLElement) =>
      Number(/translate3d\(([-\d.]+)px/.exec(el?.style.transform ?? "")?.[1]);
    // Desk c is two desks further along the row, so further right on screen.
    expect(x(c)).toBeGreaterThan(x(a));
    // Everything fits: the signs land inside the canvas.
    for (const el of p.anchors.current.values()) {
      expect(x(el)).toBeGreaterThan(0);
      expect(x(el)).toBeLessThan(1000);
    }
  });

  it("picks a task when its desk is clicked, but not at the end of a drag", async () => {
    const p = props();
    const { named, renderer } = await mount(p);
    const b = named("desk b")[0];
    if (!b) throw new Error("no desk b");
    await renderer.fireEvent(b, "onClick", { delta: 0, stopPropagation: () => {} });
    expect(p.onSelect).toHaveBeenCalledWith("b");
    await renderer.fireEvent(b, "onClick", { delta: 40, stopPropagation: () => {} });
    expect(p.onSelect).toHaveBeenCalledTimes(1);
  });

  it("draws frames while people work, and none when motion is reduced or nobody is there", async () => {
    vi.useFakeTimers();
    const watch = async (m: Awaited<ReturnType<typeof mount>>) => {
      const spy = vi.fn();
      await ReactThreeTestRenderer.act(async () => m.get().set({ invalidate: spy }));
      // Handing over the spy draws once itself; only the ticking after it counts.
      spy.mockClear();
      return spy;
    };
    const spy = await watch(await mount(props()));
    vi.advanceTimersByTime(340);
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(8);

    for (const p of [
      props({ reducedMotion: true }),
      props({ office: { desks: [], resting: [] } }),
    ]) {
      const quiet = await watch(await mount(p));
      vi.advanceTimersByTime(1000);
      expect(quiet).not.toHaveBeenCalled();
    }
  });

  it("fits the whole office to the canvas", async () => {
    const small = await mount(props({ office: { desks: [desk("a")], resting: [] } }));
    const big = await mount(
      props({
        office: {
          desks: Array.from({ length: 9 }, (_, i) => desk(`d${i}`)),
          resting: [],
        },
      }),
    );
    const zoom = (m: typeof small) => (m.get().camera as unknown as { zoom: number }).zoom;
    expect(zoom(big)).toBeLessThan(zoom(small));
    expect(zoom(big)).toBeGreaterThan(8);
  });
});
