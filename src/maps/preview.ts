import { at, clipBox, metresPerDegree, nearLongitude, type Box, type XY } from './corridor';

type PreviewBounds = [left: number, top: number, right: number, bottom: number];

export interface PreviewTile {
  path: string;
  bounds: PreviewBounds;
}

export interface PreviewRoute {
  path: string;
  bounds: PreviewBounds;
}

// Local metre coordinates keep the preview camera and its coverage stroke independent of zoom.
export function projectRoute(route: XY[]) {
  const continuous: XY[] = [];
  let prev = route[0][0];
  const bounds: Box = [prev, route[0][1], prev, route[0][1]];
  for (const [x, y] of route) {
    prev = nearLongitude(x, prev);
    continuous.push([prev, y]);
    bounds[0] = Math.min(bounds[0], prev);
    bounds[1] = Math.min(bounds[1], y);
    bounds[2] = Math.max(bounds[2], prev);
    bounds[3] = Math.max(bounds[3], y);
  }
  const lon = (bounds[0] + bounds[2]) / 2,
    lat = (bounds[1] + bounds[3]) / 2;
  const scale = metresPerDegree * Math.cos((lat * Math.PI) / 180);
  const x = (v: number) => Math.round((v - lon) * scale);
  const y = (v: number) => Math.round((lat - v) * metresPerDegree);
  const preview: PreviewRoute = {
    path: continuous.map(([a, b], i) => (i ? 'L' : 'M') + x(a) + ' ' + y(b)).join(''),
    bounds: [x(bounds[0]), y(bounds[3]), x(bounds[2]), y(bounds[1])],
  };
  return { preview, point: ([a, b]: XY): XY => [x(nearLongitude(a, lon)), y(b)] };
}

// Source tiles include a buffer. Only show the part owned by this tile, just as the encoder does.
export function previewRoad(points: number[][], bounds: Box, project: (point: XY) => XY) {
  let path = '',
    last = '';
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as XY,
      b = points[i] as XY,
      cut = clipBox(a, b, bounds);
    if (!cut) continue;
    const start = project(at(a, b, cut[0])).join(' '),
      end = project(at(a, b, cut[1])).join(' ');
    if (start === end) continue;
    if (last !== start) path += 'M' + start;
    path += 'L' + end;
    last = end;
  }
  return path;
}
