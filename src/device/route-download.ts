import { checked, DeviceError } from './mcumgr';
import { fileCrc, viewOf } from '../rte/wire';
import { RouteClient, type DeviceRoute } from './routes';

export function matchesRte(bytes: Uint8Array | undefined, route: DeviceRoute): bytes is Uint8Array {
  return (
    !!bytes &&
    bytes.length === route.size &&
    bytes.length >= 18 &&
    viewOf(bytes).getUint32(14, true) === route.crc &&
    fileCrc(bytes) === route.crc
  );
}
export interface RouteDownload {
  route: DeviceRoute;
  bytes: Uint8Array;
  off: number;
}
export async function readDeviceRoute(
  client: RouteClient,
  download: RouteDownload,
  signal: AbortSignal,
  progress: (off: number) => void,
) {
  const { route, bytes } = download;
  if (!route.downloadPath || route.state !== 'ready') throw new DeviceError('protocol');
  while (download.off < bytes.length) {
    signal.throwIfAborted();
    const off = download.off;
    const r = checked(await client.request(8, 0, 'read', { name: route.downloadPath, off }));
    if (
      r.off !== off ||
      ((off === 0 || r.len !== undefined) && r.len !== bytes.length) ||
      !(r.data instanceof Uint8Array) ||
      !r.data.length ||
      r.data.length > bytes.length - off
    )
      throw new DeviceError('protocol');
    bytes.set(r.data, off);
    download.off += r.data.length;
    progress(download.off);
  }
  if (!matchesRte(bytes, route)) {
    download.off = 0;
    throw new DeviceError('device', 64, 8);
  }
  return bytes;
}
