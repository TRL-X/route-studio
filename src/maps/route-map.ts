import { previewRoad, projectRoute, type PreviewTile } from './preview';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { readSections } from '../rte/wire';
import { MapPack, validatePack } from './armp';
import { Corridor, CorridorError, mercatorLimit, type Box, type XY } from './corridor';

const indexUrl = 'https://tiles.openfreemap.org/planet';
const roads = new Set([
  'motorway',
  'trunk',
  'primary',
  'secondary',
  'tertiary',
  'minor',
  'service',
  'busway',
  'bus_guideway',
  'raceway',
]);
const paths = new Set(['path', 'footway', 'pedestrian', 'cycleway', 'bridleway']);
function roadClass(tags: Record<string, unknown>) {
  if (tags.class === 'path' && tags.subclass === 'steps') return 3;
  if (tags.class === 'track' || (tags.class === 'path' && paths.has(String(tags.subclass)))) return 2;
  return roads.has(String(tags.class)) ? 1 : 0;
}
async function source(url: string, signal: AbortSignal) {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      credentials: 'omit',
    });
    if (!response.ok) throw new Error();
    return response;
  } catch {
    throw new CorridorError('mapSource');
  }
}
function latitude(y: number, n: number) {
  return (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
}
function row(lat: number, n: number) {
  const rad = (Math.max(-mercatorLimit, Math.min(mercatorLimit, lat)) * Math.PI) / 180;
  return Math.max(0, Math.min(n - 1, Math.floor((n * (1 - Math.asinh(Math.tan(rad)) / Math.PI)) / 2)));
}
export function routeGeometry(rte: Uint8Array, crc: number) {
  const section = readSections(rte).GEOM;
  if (new DataView(rte.buffer, rte.byteOffset).getUint32(14, true) !== crc)
    throw new CorridorError('mapGeometry');
  const view = new DataView(section.buffer, section.byteOffset, section.byteLength),
    route: XY[] = [];
  for (let i = 0; i < section.length; i += 12)
    route.push([view.getInt32(i + 4, true) / 1e7, view.getInt32(i, true) / 1e7]);
  if (route.length < 2) throw new CorridorError('mapGeometry');
  return route;
}
async function readIndex(signal: AbortSignal) {
  let template: string, z: number;
  try {
    const meta = await (await source(indexUrl, signal)).json();
    template = meta.tiles[0];
    z = meta.maxzoom;
    if (
      typeof template !== 'string' ||
      !['{z}', '{x}', '{y}'].every((key) => template.includes(key)) ||
      new URL(template).origin !== new URL(indexUrl).origin ||
      !Number.isInteger(z) ||
      z < 0 ||
      z > 20 ||
      !meta.vector_layers.some((l: { id: string }) => l.id === 'transportation')
    )
      throw new Error();
  } catch {
    throw new CorridorError('mapSource');
  }
  return { template, z };
}

export class RouteMapBuilder {
  readonly projection;
  private index?: Awaited<ReturnType<typeof readIndex>>;
  private cache = new Map<number, ArrayBuffer>();
  private cacheSize = 0;
  private previewed = new Set<number>();
  constructor(
    private route: XY[],
    private crc: number,
    private limit: number,
  ) {
    this.projection = projectRoute(route);
  }
  private async readTile(tile: number, url: string, signal: AbortSignal) {
    const cached = this.cache.get(tile);
    if (cached) {
      this.cache.delete(tile);
      this.cache.set(tile, cached);
      return cached;
    }
    const response = await source(url, signal);
    const bytes = await response.arrayBuffer();
    if (!bytes.byteLength && response.status !== 204) throw new CorridorError('mapSource');
    // Bound source bytes retained for slider adjustments to this open route.
    this.cache.set(tile, bytes);
    this.cacheSize += bytes.byteLength;
    while (this.cacheSize > 48 * 1024 * 1024) {
      const oldest = this.cache.keys().next().value!;
      this.cacheSize -= this.cache.get(oldest)!.byteLength;
      this.cache.delete(oldest);
    }
    return bytes;
  }
  async build(
    radius: number,
    signal: AbortSignal,
    progress: (done: number, total: number) => void,
    roads: (tile: PreviewTile) => void,
  ) {
    const { template, z } = (this.index ??= await readIndex(signal));
    signal.throwIfAborted();
    const n = 2 ** z,
      tiles = new Set<number>();
    const column = (lon: number) => Math.floor(((lon + 180) * n) / 360);
    const corridor = new Corridor(this.route, radius, ([west, south, east, north]) => {
      for (let y = row(north, n); y <= row(south, n); y++)
        for (let x = column(west); x <= column(east); x++) tiles.add(y * n + (((x % n) + n) % n));
    });
    const pack = new MapPack(corridor, this.limit),
      ordered = [...tiles];
    progress(0, ordered.length);
    for (let start = 0; start < ordered.length; start += 4) {
      // Fetch concurrently but encode in route order for reproducible attachments.
      const batch = await Promise.all(
        ordered.slice(start, start + 4).map(async (tile) => {
          const x = tile % n,
            y = Math.floor(tile / n);
          const url = template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
          try {
            return { tile, x, y, data: await this.readTile(tile, url, signal) };
          } catch {
            throw new CorridorError('mapSource');
          }
        }),
      );
      signal.throwIfAborted();
      for (const [index, { tile, x, y, data }] of batch.entries()) {
        const bounds: Box = [
          (x * 360) / n - 180,
          latitude(y + 1, n),
          ((x + 1) * 360) / n - 180,
          latitude(y, n),
        ];
        try {
          const paths: string[] = [];
          const needsPreview = !this.previewed.has(tile);
          const add = (line: number[][], kind: number) => {
            if (needsPreview) paths.push(previewRoad(line, bounds, this.projection.point));
            pack.addLine(line, kind, bounds);
          };
          const layer = new VectorTile(new PbfReader(new Uint8Array(data))).layers.transportation;
          for (let i = 0; layer && i < layer.length; i++) {
            const feature = layer.feature(i),
              kind = roadClass(feature.properties);
            if (!kind || feature.type !== 2) continue;
            const geometry = feature.toGeoJSON(x, y, z).geometry;
            if (geometry.type === 'LineString') add(geometry.coordinates, kind);
            if (geometry.type === 'MultiLineString') for (const line of geometry.coordinates) add(line, kind);
          }
          if (needsPreview) {
            const path = paths.join('');
            if (path) {
              const [left, bottom] = this.projection.point([bounds[0], bounds[1]]);
              const [right, top] = this.projection.point([bounds[2], bounds[3]]);
              roads({ path, bounds: [Math.min(left, right), top, Math.max(left, right), bottom] });
            }
            this.previewed.add(tile);
          }
        } catch (error) {
          if (error instanceof CorridorError) throw error;
          if (this.cache.delete(tile)) this.cacheSize -= data.byteLength;
          throw new CorridorError('mapSource');
        }
        progress(start + index + 1, ordered.length);
      }
      // Let newer radius requests interrupt even when every tile was cached.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
    }
    const bytes = pack.encode(this.crc);
    validatePack(bytes, this.crc);
    return bytes;
  }
}
