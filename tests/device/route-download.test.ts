import { test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { RouteClient, type DeviceRoute } from '../../src/device/routes';
import { readDeviceRoute, matchesRte } from '../../src/device/route-download';

test('resumes validated chunks at the next offset, rejects damaged RTEs and bad FS offsets', async () => {
  const original = new Uint8Array(readFileSync(new URL('../rte/vectors/a.rte', import.meta.url)));
  const route: DeviceRoute = {
    id: 1,
    name: 'R',
    size: original.length,
    crc: new DataView(original.buffer).getUint32(14, true),
    totalDm: 1,
    state: 'ready',
    inUse: false,
    error: 0,
    downloadPath: '/SD:/ROUTES/A.RTE',
  };
  const partial = { route, off: 10, bytes: new Uint8Array(route.size) };
  partial.bytes.set(original.slice(0, 10));
  const client = new RouteClient(async (g, c, op, f) => {
    expect([g, c, op, f.name]).toEqual([8, 0, 'read', route.downloadPath]);
    const off = Number(f.off);
    expect(off).toBeGreaterThanOrEqual(10);
    return { off, data: original.subarray(off, off + 50) };
  });
  const signal = new AbortController().signal;
  expect(await readDeviceRoute(client, partial, signal, () => {})).toEqual(original);
  partial.bytes[20] ^= 1;
  expect(matchesRte(partial.bytes, route)).toBe(false);
  await expect(readDeviceRoute(client, partial, signal, () => {})).rejects.toMatchObject({ rc: 8 });
  expect(partial.off).toBe(0);
  await expect(
    readDeviceRoute(
      new RouteClient(async () => ({ off: 1, len: route.size, data: original })),
      partial,
      signal,
      () => {},
    ),
  ).rejects.toMatchObject({ kind: 'protocol' });
});
