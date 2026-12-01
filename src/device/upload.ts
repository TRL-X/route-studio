import { fitData } from './smp';
import { checked, DeviceError } from './mcumgr';
import { RouteClient, mapGroup, routeGroup, uint, type DeviceRoute, type UploadStatus } from './routes';

export interface UploadJob {
  bytes: Uint8Array;
  map?: DeviceRoute;
  replaced?: { size: number; rev: bigint };
  prepareAttempted?: boolean;
  previousIds?: Set<number>;
  commitAttempted?: boolean;
  reqId: Uint8Array;
  uploadId?: number;
  remote?: UploadStatus;
  cancelRequested: boolean;
}
export function createUpload(bytes: Uint8Array): UploadJob {
  return { bytes: bytes.slice(), reqId: crypto.getRandomValues(new Uint8Array(16)), cancelRequested: false };
}
export type UploadProgress = {
  state: 'preparing' | 'receiving' | 'verifying' | 'ready' | 'cancelled';
  off: number;
  name?: string;
};
export const terminalUpload = (job: UploadJob) =>
  !!job.remote && ['ready', 'cancelled', 'failed', 'expired'].includes(job.remote.state);

export async function transferRoute(
  client: RouteClient,
  job: UploadJob,
  progress: (value: UploadProgress) => void,
  wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
) {
  const group = job.map ? mapGroup : routeGroup;
  const failure = (code: number) => new DeviceError('device', group, code);
  const accept = (reply: UploadStatus) => {
    if (reply.size !== job.bytes.length || (job.uploadId !== undefined && reply.uploadId !== job.uploadId))
      throw new DeviceError('protocol');
    job.uploadId = reply.uploadId;
    job.remote = reply;
    return reply;
  };
  progress({ state: 'preparing', off: 0 });
  if (job.uploadId === undefined) {
    // Repeating PREPARE with the same request ID recovers a lost PREPARE response.
    if (job.map && job.prepareAttempted && job.replaced) {
      const info = await client.mapInfo(job.map.id);
      // With a MAP still installed, replaying an unacknowledged PREPARE to cancel
      // could start a new replacement after a reboot. Leave the installed MAP alone.
      if (job.cancelRequested && info.size > 0) throw failure(10);
      if (info.size > 0 && (info.rev !== job.replaced.rev || info.size !== job.replaced.size))
        throw failure(11);
    }
    job.prepareAttempted = true;
    accept(await client.prepare(job.reqId, job.bytes.length, job.map));
  } else {
    try {
      accept(await client.uploadStatus(job.uploadId, undefined, job.map));
    } catch (error) {
      if (!(error instanceof DeviceError && error.group === group && error.rc === 2)) throw error;
      // The device can reboot after committing but before the READY response.
      // Group 66 INFO only reports size. A lost transaction cannot prove which MAP was installed.
      const catalog = !job.map && job.commitAttempted ? await client.list() : undefined;
      const crc =
        job.bytes.length >= 18
          ? new DataView(job.bytes.buffer, job.bytes.byteOffset).getUint32(14, true)
          : undefined;
      const matches = catalog?.items.filter(
        (item) =>
          item.state === 'ready' &&
          item.size === job.bytes.length &&
          (job.remote?.routeId
            ? item.id === job.remote.routeId
            : job.previousIds && !job.previousIds.has(item.id) && item.crc === crc),
      );
      if (matches?.length !== 1) {
        job.remote = { uploadId: job.uploadId, size: job.bytes.length, state: 'expired', error: 10 };
        throw failure(10);
      }
      const entry = matches[0];
      accept({
        uploadId: job.uploadId,
        routeId: entry.id,
        size: entry.size,
        state: 'ready',
        name: entry.name,
        rev: catalog!.rev,
        error: 0,
      });
    }
  }
  let remote = job.remote!;
  if (remote.state === 'receiving') {
    if (job.cancelRequested) {
      remote = accept(await client.cancel(remote.uploadId, job.map));
    } else {
      // STAT flushes/closes the FS handle; its size is the authoritative resume offset.
      const stat = checked(await client.request(8, 1, 'read', { name: remote.path }));
      let off = uint(stat.len, job.bytes.length);
      progress({ state: 'receiving', off });
      while (off < job.bytes.length && !job.cancelRequested) {
        const fields = { name: remote.path, off, ...(off === 0 && { len: job.bytes.length }) };
        const data = fitData(
          fields,
          job.bytes.subarray(off, off + Math.min(remote.maxChunk!, client.profile.routeChunkBytes)),
          client.packetLimit,
        );
        const ack = checked(await client.request(8, 0, 'write', { ...fields, data }));
        if (ack.off !== off + data.length) throw new DeviceError('protocol');
        off += data.length;
        progress({ state: 'receiving', off });
      }
      // Cancel only between complete SMP requests, never halfway through an SMP packet.
      if (!job.cancelRequested) job.commitAttempted = true;
      remote = accept(
        job.cancelRequested
          ? await client.cancel(remote.uploadId, job.map)
          : await client.commit(remote.uploadId, job.map),
      );
    }
  }
  // Poll for at most two minutes per invocation; continuing later uses the same transaction.
  const deadline = Date.now() + client.profile.routeVerifyTimeoutMs;
  while (remote.state === 'verifying') {
    progress({ state: 'verifying', off: job.bytes.length });
    if (Date.now() >= deadline) throw new DeviceError('timeout');
    await wait(Math.min(client.profile.routePollIntervalMs, deadline - Date.now()));
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new DeviceError('timeout');
    remote = accept(
      await client.uploadStatus(
        remote.uploadId,
        Math.min(client.profile.requestTimeoutMs, remaining),
        job.map,
      ),
    );
  }
  if (remote.state === 'ready') progress({ state: 'ready', off: job.bytes.length, name: remote.name });
  else if (remote.state === 'cancelled') progress({ state: 'cancelled', off: 0 });
  else throw failure(remote.error || (remote.state === 'expired' ? 10 : 8));
}
