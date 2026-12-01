import { generatePack, drawPreview } from '../maps/route-map';
import { CorridorError } from '../maps/corridor';
import type { MapInput, MapMessage } from './route-map';
self.onmessage = async ({ data }: MessageEvent<MapInput>) => {
  try {
    const { bytes, route, pack } = await generatePack(data.rte, data.crc, data.limit, (done, total) =>
      self.postMessage({ type: 'progress', done, total } satisfies MapMessage),
    );
    const image = await drawPreview(route, pack);
    self.postMessage({ type: 'result', result: { bytes, image } } satisfies MapMessage, {
      transfer: [bytes.buffer],
    });
  } catch (error) {
    self.postMessage({
      type: 'error',
      code: error instanceof CorridorError ? error.code : 'mapGeometry',
    } satisfies MapMessage);
  }
};
