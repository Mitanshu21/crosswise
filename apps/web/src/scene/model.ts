import {
  type BufferAttribute,
  Color,
  type InstancedMesh,
  Matrix4,
  Quaternion,
  Vector3,
} from "three";
import type { AgentLive, AgentLiveState } from "../store";
import type { Vendor } from "../types";
import type { Layout } from "./layout";

export const COLORS = {
  anthropic: "#e57f4f",
  openai: "#3fbf86",
  waiting: "#f0b135",
  error: "#f14d4c",
  /** The tool ring, light on a dark page and dark on a light one. */
  toolOnDark: "#d4d4d8",
  toolOnLight: "#71717a",
  floor: "#71717a",
} as const;

export const AGENT_Y = 0.65;

/** One agent as drawn: where it is now, where it is going, and how far it has faded in. */
export interface Entry {
  agentId: string;
  taskId: string;
  vendor: Vendor;
  role: AgentLive["role"];
  state: AgentLiveState;
  label: string;
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
  /** 0 when hidden, 1 when fully shown. */
  scale: number;
  leaving: boolean;
  phase: number;
  /** Place in the layout, so agents of one task sit next to each other in the list. */
  order: number;
}

interface StationEntry {
  taskId: string;
  x: number;
  z: number;
  tx: number;
  tz: number;
  scale: number;
  leaving: boolean;
}

/** The instanced meshes and line buffers the model writes into each frame. */
export interface Targets {
  agents: InstancedMesh;
  rings: InstancedMesh;
  platforms: InstancedMesh;
  packets: InstancedMesh;
  links: {
    position: BufferAttribute;
    color: BufferAttribute;
    setDrawRange(start: number, count: number): void;
  };
}

const vendorColor = { anthropic: new Color(COLORS.anthropic), openai: new Color(COLORS.openai) };
const waitingColor = new Color(COLORS.waiting);
const errorColor = new Color(COLORS.error);
const toolColors = { dark: new Color(COLORS.toolOnDark), light: new Color(COLORS.toolOnLight) };
const floorColor = new Color(COLORS.floor);

const matrix = new Matrix4();
const position = new Vector3();
const rotation = new Quaternion();
const scale = new Vector3();
const xAxis = new Vector3(1, 0, 0);
const yAxis = new Vector3(0, 1, 0);
const tilt = new Quaternion();
const spin = new Quaternion();

/** Small stable number from an id, so each agent bobs on its own beat. */
function phaseOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return (((h >>> 0) % 1000) / 1000) * Math.PI * 2;
}

/**
 * Holds what the 3D view shows and moves it a frame at a time. It never touches React,
 * so a frame costs one pass over the agents and no re-render.
 */
export class SceneModel {
  readonly entries: Entry[] = [];
  readonly #byId = new Map<string, Entry>();
  readonly #stations: StationEntry[] = [];
  readonly #stationById = new Map<string, StationEntry>();
  readonly #waitingTasks = new Set<string>();
  /** Whether the page is dark, which decides the tool ring's colour. */
  dark = false;

  /** Takes in a new layout. Agents that left fade out where they stood. */
  sync(next: Layout): void {
    const seen = new Set<string>();
    next.placements.forEach(({ agent, x, z }, order) => {
      seen.add(agent.agentId);
      const entry = this.#byId.get(agent.agentId);
      if (entry) {
        entry.order = order;
        entry.tx = x;
        entry.tz = z;
        entry.state = agent.state;
        entry.label = agent.label;
        entry.leaving = false;
      } else {
        const created: Entry = {
          agentId: agent.agentId,
          taskId: agent.taskId,
          vendor: agent.vendor,
          role: agent.role,
          state: agent.state,
          label: agent.label,
          x,
          y: AGENT_Y,
          z,
          tx: x,
          tz: z,
          scale: 0,
          leaving: false,
          phase: phaseOf(agent.agentId),
          order,
        };
        this.entries.push(created);
        this.#byId.set(agent.agentId, created);
      }
    });
    for (const entry of this.entries) {
      if (seen.has(entry.agentId) || entry.leaving) continue;
      // Agents on their way out move to the end, keeping their order, so they never sit
      // between two agents of a task that is still running.
      entry.leaving = true;
      entry.order += 1e9;
    }
    this.entries.sort((a, b) => a.order - b.order);

    const stationsSeen = new Set<string>();
    for (const { taskId, x, z } of next.stations) {
      stationsSeen.add(taskId);
      const station = this.#stationById.get(taskId);
      if (station) {
        station.tx = x;
        station.tz = z;
        station.leaving = false;
      } else {
        const created = { taskId, x, z, tx: x, tz: z, scale: 0, leaving: false };
        this.#stations.push(created);
        this.#stationById.set(taskId, created);
      }
    }
    for (const station of this.#stations)
      if (!stationsSeen.has(station.taskId)) station.leaving = true;
  }

  /** The agent drawn at an instance index, unless it is on its way out. */
  agentAt(index: number): Entry | undefined {
    const entry = this.entries[index];
    return entry && !entry.leaving ? entry : undefined;
  }

  /**
   * Moves everything on by `dt` seconds and writes the result into `targets`.
   * Returns true while anything is still moving, so an idle scene can stop drawing:
   * agents that are thinking or using a tool move all the time, waiting ones hold still.
   */
  step(t: number, dt: number, targets: Targets, reducedMotion: boolean): boolean {
    const ease = reducedMotion ? 1 : 1 - Math.exp(-dt * 7);
    const fade = reducedMotion ? 1 : 1 - Math.exp(-dt * 9);
    let settling = false;
    let lively = false;

    // Agents.
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i] as Entry;
      e.x += (e.tx - e.x) * ease;
      e.z += (e.tz - e.z) * ease;
      const goal = e.leaving ? 0 : 1;
      e.scale += (goal - e.scale) * fade;
      if (Math.abs(goal - e.scale) < 0.002) e.scale = goal;
      if (e.leaving && e.scale === 0) {
        this.entries.splice(i, 1);
        this.#byId.delete(e.agentId);
        continue;
      }
      if (e.scale !== goal || Math.abs(e.tx - e.x) > 0.001 || Math.abs(e.tz - e.z) > 0.001) {
        settling = true;
      }
    }

    const agentCap = targets.agents.instanceMatrix.count;
    const ringCap = targets.rings.instanceMatrix.count;
    let rings = 0;
    const n = Math.min(this.entries.length, agentCap);
    for (let i = 0; i < n; i++) {
      const e = this.entries[i] as Entry;
      if (e.state === "thinking" || e.state === "tool") lively = true;
      const lift = e.state === "tool" ? 0.18 : 0;
      const bob = reducedMotion || e.state !== "thinking" ? 0 : Math.sin(t * 2.4 + e.phase) * 0.1;
      e.y = AGENT_Y + lift + bob;
      const pulse =
        reducedMotion || e.state !== "thinking" ? 1 : 1 + Math.sin(t * 4.5 + e.phase) * 0.05;
      const s = e.scale * pulse;
      position.set(e.x, e.y, e.z);
      scale.set(s, s, s);
      rotation.identity();
      targets.agents.setMatrixAt(i, matrix.compose(position, rotation, scale));
      const color = e.state === "error" ? errorColor : vendorColor[e.vendor];
      targets.agents.setColorAt(i, color);

      if ((e.state === "tool" || e.state === "waiting") && rings < ringCap) {
        if (e.state === "tool") {
          tilt.setFromAxisAngle(xAxis, Math.PI / 2 - 0.45);
          spin.setFromAxisAngle(yAxis, reducedMotion ? 0 : t * 2.2 + e.phase);
          rotation.multiplyQuaternions(spin, tilt);
          scale.setScalar(e.scale);
          targets.rings.setColorAt(rings, this.dark ? toolColors.dark : toolColors.light);
        } else {
          rotation.setFromAxisAngle(xAxis, Math.PI / 2);
          scale.setScalar(e.scale);
          targets.rings.setColorAt(rings, waitingColor);
        }
        targets.rings.setMatrixAt(rings, matrix.compose(position, rotation, scale));
        rings++;
      }
    }
    targets.agents.count = n;
    targets.rings.count = rings;
    targets.agents.instanceMatrix.needsUpdate = true;
    targets.rings.instanceMatrix.needsUpdate = true;
    if (targets.agents.instanceColor) targets.agents.instanceColor.needsUpdate = true;
    if (targets.rings.instanceColor) targets.rings.instanceColor.needsUpdate = true;

    // Task platforms, tinted amber while any of their agents waits for you.
    const waitingTasks = this.#waitingTasks;
    waitingTasks.clear();
    for (const e of this.entries)
      if (e.state === "waiting" && !e.leaving) waitingTasks.add(e.taskId);
    for (let i = this.#stations.length - 1; i >= 0; i--) {
      const st = this.#stations[i] as StationEntry;
      st.x += (st.tx - st.x) * ease;
      st.z += (st.tz - st.z) * ease;
      const goal = st.leaving ? 0 : 1;
      st.scale += (goal - st.scale) * fade;
      if (Math.abs(goal - st.scale) < 0.002) st.scale = goal;
      if (st.leaving && st.scale === 0) {
        this.#stations.splice(i, 1);
        this.#stationById.delete(st.taskId);
        continue;
      }
      if (st.scale !== goal || Math.abs(st.tx - st.x) > 0.001 || Math.abs(st.tz - st.z) > 0.001) {
        settling = true;
      }
    }
    const platforms = Math.min(this.#stations.length, targets.platforms.instanceMatrix.count);
    rotation.identity();
    for (let i = 0; i < platforms; i++) {
      const st = this.#stations[i] as StationEntry;
      position.set(st.x, 0, st.z);
      scale.set(st.scale, 1, st.scale);
      targets.platforms.setMatrixAt(i, matrix.compose(position, rotation, scale));
      targets.platforms.setColorAt(i, waitingTasks.has(st.taskId) ? waitingColor : floorColor);
    }
    targets.platforms.count = platforms;
    targets.platforms.instanceMatrix.needsUpdate = true;
    if (targets.platforms.instanceColor) targets.platforms.instanceColor.needsUpdate = true;

    // Links between agents on the same task, and the work passing along them.
    const { position: linkPos, color: linkColor } = targets.links;
    const linkCap = Math.floor(linkPos.count / 2);
    const packetCap = targets.packets.instanceMatrix.count;
    let links = 0;
    let packets = 0;
    rotation.identity();
    for (let i = 1; i < n; i++) {
      const a = this.entries[i - 1] as Entry;
      const b = this.entries[i] as Entry;
      if (a.taskId !== b.taskId || links >= linkCap) continue;
      linkPos.setXYZ(links * 2, a.x, a.y, a.z);
      linkPos.setXYZ(links * 2 + 1, b.x, b.y, b.z);
      const ca = vendorColor[a.vendor];
      const cb = vendorColor[b.vendor];
      const dim = Math.min(a.scale, b.scale);
      linkColor.setXYZ(links * 2, ca.r * dim, ca.g * dim, ca.b * dim);
      linkColor.setXYZ(links * 2 + 1, cb.r * dim, cb.g * dim, cb.b * dim);
      links++;

      if (reducedMotion || packets >= packetCap) continue;
      const doer = a.role === "doer" ? a : b;
      const reviewer = doer === a ? b : a;
      let from: Entry | undefined;
      let to: Entry | undefined;
      if (reviewer.state === "thinking") [from, to] = [doer, reviewer];
      else if (doer.state === "thinking" && reviewer.state === "waiting")
        [from, to] = [reviewer, doer];
      if (!from || !to) continue;
      const u = (t * 0.7 + a.phase) % 1;
      position.set(
        from.x + (to.x - from.x) * u,
        from.y + (to.y - from.y) * u + Math.sin(Math.PI * u) * 0.35,
        from.z + (to.z - from.z) * u,
      );
      scale.setScalar(dim);
      targets.packets.setMatrixAt(packets, matrix.compose(position, rotation, scale));
      targets.packets.setColorAt(packets, vendorColor[from.vendor]);
      packets++;
    }
    targets.links.setDrawRange(0, links * 2);
    linkPos.needsUpdate = true;
    linkColor.needsUpdate = true;
    targets.packets.count = packets;
    targets.packets.instanceMatrix.needsUpdate = true;
    if (targets.packets.instanceColor) targets.packets.instanceColor.needsUpdate = true;

    return settling || (!reducedMotion && lively);
  }
}
