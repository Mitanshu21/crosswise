/** Where one desk stands on the floor, in world units, facing the camera's left. */
export interface Spot {
  x: number;
  z: number;
}

export interface Floor {
  /** One spot per desk: the running tasks first, then empty desks up to three. */
  desks: Spot[];
  couch: Spot;
  /** The floor's corners, with room to walk around the edge. */
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export const DESK_GAP = 4;
/** Desks per row. Fixed, so a desk never moves when another task starts or ends. */
export const COLS = 3;
/** An office never looks emptier than this many desks. */
export const MIN_DESKS = 3;

/** Desks in rows, the lounge in front, so a new task gets the next desk and the others stay. */
export function floorFor(tasks: number): Floor {
  const slots = Math.max(MIN_DESKS, tasks);
  const cols = COLS;
  const rows = Math.ceil(slots / cols);
  const desks = Array.from({ length: slots }, (_, i) => ({
    x: (i % cols) * DESK_GAP,
    z: Math.floor(i / cols) * DESK_GAP,
  }));
  const width = (cols - 1) * DESK_GAP;
  const couch = { x: width / 2, z: rows * DESK_GAP - 0.4 };
  return { desks, couch, minX: -2.2, maxX: width + 3.2, minZ: -1.6, maxZ: couch.z + 2.4 };
}
