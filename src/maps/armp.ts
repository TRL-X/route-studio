import { crc32 } from '../crc32';
import {
  at,
  boundsOf,
  clipBox,
  Corridor,
  CorridorError,
  gridE7,
  insideCorridor,
  visitCells,
  type Cell,
  type XY,
  type Box,
} from './corridor';

interface Line {
  kind: number;
  points: XY[];
}
interface Tile {
  cell: Cell;
  lines: Line[];
}
export class MapPack {
  private tiles = new Map<Cell, Tile>();
  private size = 24;
  constructor(
    readonly corridor: Corridor,
    readonly limit: number,
  ) {}

  private append(cell: Cell, kind: number, previous: Line | undefined, from: XY, to: XY) {
    let tile = this.tiles.get(cell);
    if (!tile) {
      tile = { cell, lines: [] };
      this.tiles.set(cell, tile);
      this.size += 16;
    }
    let line = previous;
    const last = line?.points.at(-1);
    if (!line || !last || last[0] !== from[0] || last[1] !== from[1] || line.points.length === 65535) {
      line = { kind, points: [from] };
      tile.lines.push(line);
      this.size += 8;
    }
    line.points.push(to);
    this.size += 4;
    if (this.size > this.limit) throw new CorridorError('mapSize');
    return line;
  }

  addLine(points: number[][], kind: number, sourceBounds: Box) {
    let ends = new Map<Cell, Line>();
    for (let i = 1; i < points.length; i++) {
      const previous = ends;
      ends = new Map();
      const a = points[i - 1] as XY,
        b = points[i] as XY;
      // Vector tiles contain a buffer outside their own footprint. Roads lying
      // exactly along an edge belong to the tile on its east or south side.
      const cut = clipBox(a, b, sourceBounds);
      if (!cut) continue;
      const p = at(a, b, cut[0]),
        q = at(a, b, cut[1]);
      const onEdge = (axis: 0 | 1, value: number) =>
        Math.abs(p[axis] - value) < 1e-10 && Math.abs(q[axis] - value) < 1e-10;
      if (onEdge(0, sourceBounds[2]) || onEdge(1, sourceBounds[1])) continue;
      visitCells(boundsOf(p, q), (x, y) => {
        const cell = this.corridor.cell(x, y);
        if (!cell) return;
        const west = x * gridE7,
          south = y * gridE7;
        const bounds: Box = [west / 1e7, south / 1e7, (west + gridE7) / 1e7, (south + gridE7) / 1e7];
        const part = clipBox(p, q, bounds);
        if (!part) return;
        const start = at(p, q, part[0]),
          end = at(p, q, part[1]);
        const vertex = (t: number): XY => {
          const [lon, lat] = at(start, end, t);
          return [Math.round(lon * 1e7) - west, Math.round(lat * 1e7) - south];
        };
        let line = previous.get(cell);
        for (const [lo, hi] of insideCorridor(start, end, cell, this.corridor.radius)) {
          const from = vertex(lo),
            to = vertex(hi);
          if (from[0] === to[0] && from[1] === to[1]) continue;
          line = this.append(cell, kind, line, from, to);
          ends.set(cell, line);
        }
      });
    }
  }
  encode(sourceCrc: number) {
    if (!this.tiles.size) throw new CorridorError('mapEmpty');
    const bytes = new Uint8Array(this.size),
      v = new DataView(bytes.buffer);
    bytes.set([65, 82, 77, 80]);
    v.setUint16(4, 1, true);
    v.setUint32(8, this.size, true);
    v.setUint32(12, sourceCrc, true);
    v.setUint32(20, this.tiles.size, true);
    let index = 24,
      off = index + this.tiles.size * 16;
    for (const { cell, lines } of [...this.tiles.values()].sort(
      (a, b) => a.cell.south - b.cell.south || a.cell.west - b.cell.west,
    )) {
      const start = off;
      for (const line of lines) {
        bytes[off] = line.kind;
        v.setUint16(off + 2, line.points.length, true);
        off += 4;
        for (const [x, y] of line.points) {
          v.setUint16(off, x, true);
          v.setUint16(off + 2, y, true);
          off += 4;
        }
      }
      v.setInt32(index, cell.south, true);
      v.setInt32(index + 4, cell.west, true);
      v.setUint32(index + 8, start, true);
      v.setUint32(index + 12, off - start, true);
      index += 16;
    }
    v.setUint32(16, crc32(bytes), true);
    return bytes;
  }
  forEachLine(visit: (lon: number, lat: number, points: XY[]) => void) {
    for (const { cell, lines } of this.tiles.values())
      for (const line of lines) visit(cell.west, cell.south, line.points);
  }
}

/** Check the finished attachment before presenting it for a destructive replacement. */
export function validatePack(bytes: Uint8Array, sourceCrc: number) {
  const bad = () => {
    throw new CorridorError('mapGeometry');
  };
  if (bytes.length < 24) bad();
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (i: number) => v.getUint32(i, true);
  if (v.getUint32(0) !== 0x41524d50 || u32(4) !== 1 || u32(8) !== bytes.length || u32(12) !== sourceCrc)
    bad();
  const crc = crc32(bytes.subarray(20), crc32(new Uint8Array(4), crc32(bytes.subarray(0, 16))));
  if (u32(16) !== crc) bad();
  const count = u32(20);
  let offset = 24 + count * 16;
  if (offset > bytes.length) bad();
  let previousSouth = -Infinity,
    previousWest = -Infinity;
  for (let i = 0; i < count; i++) {
    const entry = 24 + i * 16,
      south = v.getInt32(entry, true),
      west = v.getInt32(entry + 4, true);
    const end = offset + u32(entry + 12);
    if (
      south < -900000000 ||
      south >= 900000000 ||
      west < -1800000000 ||
      west >= 1800000000 ||
      south % gridE7 !== 0 ||
      west % gridE7 !== 0 ||
      south < previousSouth ||
      (south === previousSouth && west <= previousWest) ||
      u32(entry + 8) !== offset ||
      end - offset < 12 ||
      end > bytes.length
    )
      bad();
    previousSouth = south;
    previousWest = west;
    while (offset < end) {
      if (offset + 4 > end || bytes[offset] < 1 || bytes[offset] > 3 || bytes[offset + 1] !== 0) bad();
      const vertices = v.getUint16(offset + 2, true);
      offset += 4;
      if (vertices < 2 || offset + vertices * 4 > end) bad();
      for (let j = 0; j < vertices; j++, offset += 4)
        if (v.getUint16(offset, true) > gridE7 || v.getUint16(offset + 2, true) > gridE7) bad();
    }
  }
  if (offset !== bytes.length) bad();
}
