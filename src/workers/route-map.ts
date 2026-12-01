import type { CorridorError } from '../maps/corridor';
import type { PreviewRoute, PreviewTile } from '../maps/preview';

export type MapRequest =
  | { type: 'open'; rte: Uint8Array; crc: number; limit: number }
  | { type: 'invalidate'; id: number }
  | { type: 'build'; id: number; radius: number };

export type MapMessage =
  | { type: 'route'; preview: PreviewRoute }
  | { type: 'roads'; tile: PreviewTile }
  | { type: 'progress'; id: number; done: number; total: number }
  | { type: 'result'; id: number; radius: number; bytes: Uint8Array<ArrayBuffer> }
  | { type: 'error'; id?: number; code: CorridorError['code'] };

export class MapBuilderWorker {
  private worker = new Worker(new URL('./route-map.worker.ts', import.meta.url), { type: 'module' });
  private id = 0;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(input: Extract<MapRequest, { type: 'open' }>, receive: (message: MapMessage) => void) {
    this.worker.onmessage = ({ data }: MessageEvent<MapMessage>) => {
      if (!('id' in data) || data.id === undefined || data.id === this.id) receive(data);
    };
    this.worker.onerror = () => receive({ type: 'error', code: 'mapGeometry' });
    this.worker.postMessage(input);
  }
  build(radius: number, delay = 0) {
    clearTimeout(this.timer);
    const id = ++this.id;
    this.worker.postMessage({ type: 'invalidate', id } satisfies MapRequest);
    this.timer = setTimeout(
      () => this.worker.postMessage({ type: 'build', id, radius } satisfies MapRequest),
      delay,
    );
  }
  close() {
    clearTimeout(this.timer);
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.terminate();
  }
}
