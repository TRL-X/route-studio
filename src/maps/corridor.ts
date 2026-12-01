/** WGS84 coordinates in degrees, in longitude / latitude order. */
export type XY = [number, number];
export type Box = [west: number, south: number, east: number, north: number];
type Interval = [number, number];
export const gridE7 = 30000;
export const mapRadius = { min: 100, default: 300, max: 1000 } as const;
export function validRadius(value: number) {
  return Number.isInteger(value) && value >= mapRadius.min && value <= mapRadius.max;
}
const step = gridE7 / 1e7;
export const metresPerDegree = 111195.08;
export const mercatorLimit = 85.0511287798066;

export class CorridorError extends Error {
  constructor(
    readonly code: 'mapCoverage' | 'mapComplex' | 'mapSource' | 'mapEmpty' | 'mapSize' | 'mapGeometry',
  ) {
    super(code);
  }
}
export const nearLongitude = (lon: number, origin: number) => lon - 360 * Math.round((lon - origin) / 360);
export const at = (a: XY, b: XY, t: number): XY => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

// Liang–Barsky clipping, retaining the parameters on the original segment.
export function clipBox(a: XY, b: XY, bounds: Box): Interval | undefined {
  let lo = 0,
    hi = 1;
  for (const axis of [0, 1] as const) {
    const delta = b[axis] - a[axis];
    if (!delta) {
      if (a[axis] < bounds[axis] || a[axis] > bounds[axis + 2]) return;
    } else {
      const t0 = (bounds[axis] - a[axis]) / delta,
        t1 = (bounds[axis + 2] - a[axis]) / delta;
      lo = Math.max(lo, Math.min(t0, t1));
      hi = Math.min(hi, Math.max(t0, t1));
      if (hi <= lo) return;
    }
  }
  return [lo, hi];
}

interface Leg {
  start: XY;
  scale: number;
  length: number;
  cos: number;
  sin: number;
}
export interface Cell {
  west: number; // signed E7 grid origin
  south: number;
  legs: Leg[];
}
function cellKey(x: number, y: number) {
  return y * 120000 + ((((x + 60000) % 120000) + 120000) % 120000);
}
export function visitCells(box: Box, visit: (x: number, y: number) => void) {
  for (let y = Math.floor((box[1] * 1e7) / gridE7); y <= Math.floor((box[3] * 1e7) / gridE7); y++)
    for (let x = Math.floor((box[0] * 1e7) / gridE7); x <= Math.floor((box[2] * 1e7) / gridE7); x++)
      visit(x, y);
}
export const boundsOf = (a: XY, b: XY): Box => [
  Math.min(a[0], b[0]),
  Math.min(a[1], b[1]),
  Math.max(a[0], b[0]),
  Math.max(a[1], b[1]),
];
export class Corridor {
  readonly cells = new Map<number, Cell>();
  constructor(
    route: XY[],
    readonly radius: number = mapRadius.default,
    cover?: (bounds: Box) => void,
  ) {
    if (!validRadius(radius) || route.length < 2) throw new CorridorError('mapGeometry');
    const dy = radius / metresPerDegree;
    if (
      route.some(
        (p) =>
          !Number.isFinite(p[0]) ||
          Math.abs(p[0]) > 180 ||
          !Number.isFinite(p[1]) ||
          Math.abs(p[1]) + dy > mercatorLimit,
      )
    )
      throw new CorridorError('mapCoverage');
    let references = 0;
    for (let i = 1; i < route.length; i++) {
      const a = route[i - 1],
        b: XY = [nearLongitude(route[i][0], a[0]), route[i][1]];
      // Bound each grid lookup even for sparse routes with long diagonal segments.
      const count = Math.max(1, Math.ceil(Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])) / step));
      for (let j = 0; j < count; j++) {
        const start = at(a, b, j / count),
          end = at(a, b, (j + 1) / count);
        const scale = metresPerDegree * Math.cos(((start[1] + end[1]) * Math.PI) / 360);
        const east = (end[0] - start[0]) * scale,
          north = (end[1] - start[1]) * metresPerDegree;
        const length = Math.hypot(east, north);
        if (!length) continue;
        const leg: Leg = { start, scale, length, cos: east / length, sin: north / length };
        const [west, south, eastBound, northBound] = boundsOf(start, end);
        const dx = radius / scale;
        const bounds: Box = [west - dx, south - dy, eastBound + dx, northBound + dy];
        cover?.(bounds);
        visitCells(bounds, (x, y) => {
          const key = cellKey(x, y);
          let cell = this.cells.get(key);
          if (!cell) {
            const longitude = x - 120000 * Math.floor((x + 60000) / 120000);
            cell = { west: longitude * gridE7, south: y * gridE7, legs: [] };
            this.cells.set(key, cell);
          }
          // Bound the worker's index for pathological worldwide geometries.
          if (++references > 4_000_000 || this.cells.size > 250_000) throw new CorridorError('mapComplex');
          cell.legs.push(leg);
        });
      }
    }
  }
  cell(x: number, y: number) {
    return this.cells.get(cellKey(x, y));
  }
}

// A leg's buffer consists of a rectangle and its two round ends. Merge all
// overlapping intervals so switchbacks and retraced routes never duplicate roads.
export function insideCorridor(a: XY, b: XY, cell: Cell, radius: number): Interval[] {
  const ranges: Interval[] = [];
  for (const leg of cell.legs) {
    const project = (p: XY): XY => {
      const x = (nearLongitude(p[0], leg.start[0]) - leg.start[0]) * leg.scale,
        y = (p[1] - leg.start[1]) * metresPerDegree;
      return [x * leg.cos + y * leg.sin, -x * leg.sin + y * leg.cos];
    };
    const p = project(a),
      q = project(b);
    const rect = clipBox(p, q, [0, -radius, leg.length, radius]);
    if (rect) ranges.push(rect);
    const dx = q[0] - p[0],
      dy = q[1] - p[1],
      norm = dx * dx + dy * dy;
    if (!norm) continue;
    for (const center of [0, leg.length]) {
      const x = p[0] - center;
      const cross = x * dy - p[1] * dx;
      const discriminant = radius * radius * norm - cross * cross;
      if (discriminant <= 0) continue;
      const t = -(x * dx + p[1] * dy) / norm,
        span = Math.sqrt(discriminant) / norm;
      const lo = Math.max(0, t - span),
        hi = Math.min(1, t + span);
      if (hi > lo) ranges.push([lo, hi]);
    }
    if (rect?.[0] === 0 && rect[1] === 1) return [rect];
  }
  ranges.sort((l, r) => l[0] - r[0]);
  const merged: Interval[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1] + 1e-10) last[1] = Math.max(last[1], range[1]);
    else merged.push(range);
  }
  return merged;
}
