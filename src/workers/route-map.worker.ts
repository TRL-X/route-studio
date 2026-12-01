import { RouteMapBuilder, routeGeometry } from '../maps/route-map';
import { CorridorError } from '../maps/corridor';
import type { MapRequest, MapMessage } from './route-map';

let builder: RouteMapBuilder;
let latest = 0;
let active: AbortController | undefined;
let pending: Extract<MapRequest, { type: 'build' }> | undefined;
let running = false;
function post(message: MapMessage, transfer: Transferable[] = []) {
  self.postMessage(message, { transfer });
}

async function run() {
  if (running) return;
  running = true;
  try {
    while (pending) {
      const { id, radius } = pending;
      pending = undefined;
      active = new AbortController();
      try {
        const bytes = await builder.build(
          radius,
          active.signal,
          (done, total) => post({ type: 'progress', id, done, total }),
          (tile) => post({ type: 'roads', tile }),
        );
        if (bytes && latest === id) post({ type: 'result', id, radius, bytes }, [bytes.buffer]);
      } catch (error) {
        if (latest === id)
          post({ type: 'error', id, code: error instanceof CorridorError ? error.code : 'mapSource' });
      } finally {
        active.abort();
        active = undefined;
      }
    }
  } finally {
    running = false;
  }
}

self.onmessage = ({ data }: MessageEvent<MapRequest>) => {
  if (data.type === 'open') {
    try {
      builder = new RouteMapBuilder(routeGeometry(data.rte, data.crc), data.crc, data.limit);
      post({ type: 'route', preview: builder.projection.preview });
    } catch {
      post({ type: 'error', code: 'mapGeometry' });
    }
    return;
  }
  latest = data.id;
  if (data.type === 'invalidate') {
    active?.abort();
    pending = undefined;
    return;
  }
  pending = data;
  void run();
};
