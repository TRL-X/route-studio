import { CorridorError } from '../maps/corridor';
export interface MapInput {
  rte: Uint8Array;
  crc: number;
  limit: number;
}
export interface MapResult {
  bytes: Uint8Array<ArrayBuffer>;
  image: Blob;
}
export type MapMessage =
  | { type: 'progress'; done: number; total: number }
  | { type: 'result'; result: MapResult }
  | { type: 'error'; code: CorridorError['code'] };

export function buildMap(
  input: MapInput,
  signal: AbortSignal,
  progress: (done: number, total: number) => void,
): Promise<MapResult> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./route-map.worker.ts', import.meta.url), { type: 'module' });
    const stop = () => {
      worker.terminate();
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      stop();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    worker.onerror = () => {
      stop();
      reject(new CorridorError('mapGeometry'));
    };
    worker.onmessage = ({ data }: MessageEvent<MapMessage>) => {
      if (data.type === 'progress') return progress(data.done, data.total);
      stop();
      if (data.type === 'result') resolve(data.result);
      else reject(new CorridorError(data.code));
    };
    worker.postMessage(input);
  });
}
