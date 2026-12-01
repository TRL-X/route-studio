import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { readSections } from '../rte/wire';
import { MapPack, validatePack } from './armp';
import {
  Corridor,
  CorridorError,
  radius,
  metresPerDegree,
  mercatorLimit,
  nearLongitude,
  type Box,
  type XY,
} from './corridor';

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
async function source(url: string) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(30000), credentials: 'omit' });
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
export async function generatePack(
  rte: Uint8Array,
  crc: number,
  limit: number,
  progress: (done: number, total: number) => void,
) {
  const section = readSections(rte).GEOM;
  if (new DataView(rte.buffer, rte.byteOffset).getUint32(14, true) !== crc)
    throw new CorridorError('mapGeometry');
  const view = new DataView(section.buffer, section.byteOffset, section.byteLength),
    route: XY[] = [];
  for (let i = 0; i < section.length; i += 12)
    route.push([view.getInt32(i + 4, true) / 1e7, view.getInt32(i, true) / 1e7]);
  let template: string, z: number;
  try {
    const meta = await (await source(indexUrl)).json();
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
  const n = 2 ** z,
    tiles = new Set<number>();
  const column = (lon: number) => Math.floor(((lon + 180) * n) / 360);
  const corridor = new Corridor(route, ([west, south, east, north]) => {
    for (let y = row(north, n); y <= row(south, n); y++)
      for (let x = column(west); x <= column(east); x++) tiles.add(y * n + (((x % n) + n) % n));
  });
  const pack = new MapPack(corridor, limit),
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
          const response = await source(url);
          const data = await response.arrayBuffer();
          if (!data.byteLength && response.status !== 204) throw new CorridorError('mapSource');
          return { x, y, data };
        } catch {
          throw new CorridorError('mapSource');
        }
      }),
    );
    for (const [index, { x, y, data }] of batch.entries()) {
      const bounds: Box = [
        (x * 360) / n - 180,
        latitude(y + 1, n),
        ((x + 1) * 360) / n - 180,
        latitude(y, n),
      ];
      try {
        const layer = new VectorTile(new PbfReader(new Uint8Array(data))).layers.transportation;
        for (let i = 0; layer && i < layer.length; i++) {
          const feature = layer.feature(i),
            kind = roadClass(feature.properties);
          if (!kind || feature.type !== 2) continue;
          const geometry = feature.toGeoJSON(x, y, z).geometry;
          if (geometry.type === 'LineString') pack.addLine(geometry.coordinates, kind, bounds);
          if (geometry.type === 'MultiLineString')
            for (const line of geometry.coordinates) pack.addLine(line, kind, bounds);
        }
      } catch (error) {
        if (error instanceof CorridorError) throw error;
        throw new CorridorError('mapSource');
      }
      progress(start + index + 1, ordered.length);
    }
  }
  const bytes = pack.encode(crc);
  validatePack(bytes, crc);
  return { bytes, route, pack };
}

export async function drawPreview(route: XY[], pack: MapPack) {
  const canvas = new OffscreenCanvas(900, 320),
    ctx = canvas.getContext('2d')!;
  let prev = route[0][0],
    west = prev,
    east = prev,
    south = route[0][1],
    north = south;
  const continuous = route.map(([x, y]): XY => {
    prev = nearLongitude(x, prev);
    west = Math.min(west, prev);
    east = Math.max(east, prev);
    south = Math.min(south, y);
    north = Math.max(north, y);
    return [prev, y];
  });
  const center = (west + east) / 2,
    mid = (south + north) / 2,
    k = Math.cos((mid * Math.PI) / 180);
  const padding = (2 * radius) / metresPerDegree;
  const zoom = Math.min(860 / ((east - west) * k + padding), 280 / (north - south + padding));
  const px = (lon: number) => (lon - center) * k * zoom + 450,
    py = (lat: number) => (mid - lat) * zoom + 160;
  ctx.fillStyle = '#f3f5f4';
  ctx.fillRect(0, 0, 900, 320);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = '#838d8c';
  ctx.lineWidth = 1.5;
  pack.forEachLine((lon, lat, points) => {
    ctx.beginPath();
    for (const [i, [x, y]] of points.entries()) {
      const xx = px(nearLongitude((lon + x) / 1e7, center)),
        yy = py((lat + y) / 1e7);
      if (i === 0) ctx.moveTo(xx, yy);
      else ctx.lineTo(xx, yy);
    }
    ctx.stroke();
  });
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#0857aa';
  ctx.beginPath();
  for (const [i, [lon, lat]] of continuous.entries()) {
    if (!i) ctx.moveTo(px(lon), py(lat));
    else ctx.lineTo(px(lon), py(lat));
  }
  ctx.stroke();
  return canvas.convertToBlob({ type: 'image/png' });
}
