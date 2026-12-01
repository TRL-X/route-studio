import { selectOption } from '../controls';
import { expect, test } from '@playwright/test';
import { PbfWriter } from 'pbf';
import { writeRte } from '../../src/rte';
import { MapPack, validatePack } from '../../src/maps/armp';
import { Corridor } from '../../src/maps/corridor';
import { Firmware } from '../device/firmware';
import { devicePeer } from './device-peer';
import { deviceCommand } from './files';

function roadTile() {
  const p = new PbfWriter();
  p.writeMessage(
    3,
    (_, layer) => {
      layer.writeStringField(1, 'transportation');
      layer.writeMessage(
        2,
        (_, f) => {
          f.writePackedVarint(2, [0, 0]);
          f.writeVarintField(3, 2);
          // Line from (0,2048) to (4096,2048) in native tile coordinates.
          f.writePackedVarint(4, [9, 0, 4096, 10, 8192, 0]);
        },
        null,
      );
      layer.writeStringField(3, 'class');
      layer.writeMessage(4, (_, value) => value.writeStringField(1, 'minor'), null);
      layer.writeVarintField(5, 4096);
      layer.writeVarintField(15, 2);
    },
    null,
  );
  return Buffer.from(p.finish());
}
for (const transport of ['ble', 'usb'] as const) {
  test('previews and resumes an installed route map over ' + transport, async ({ page }) => {
    const replacing = transport === 'ble';
    const peer = new Firmware(),
      id = 70;
    const anchor = (i: number) => ({ vertexId: String(i), fraction: 0 });
    const bytes = writeRte({
      name: 'Park loop',
      vertices: [
        { id: '1', lat: 0.01, lon: 0.008 },
        { id: '2', lat: 0.013, lon: 0.013 },
      ],
      elevationReference: 0,
      elevation: [
        { anchor: anchor(1), height: 2 },
        { anchor: anchor(2), height: 3 },
      ],
      stations: [
        { id: '1', kind: 'start', name: 'Start', boundary: true, anchor: anchor(1) },
        { id: '2', kind: 'finish', name: 'Finish', boundary: true, anchor: anchor(2) },
      ],
    });
    const crc = new DataView(bytes.buffer).getUint32(14, true);
    peer.items = [
      { id, name: 'Park loop', size: bytes.length, total_dm: 6500, in_use: false, state: 'ready', error: 0 },
    ];
    peer.routes.set(id, bytes);
    if (replacing) peer.maps.set(id, new Uint8Array(32));
    await devicePeer(page, peer);
    const origin = 'https://tiles.openfreemap.org/planet';
    await page.route(origin, (r) =>
      r.fulfill({
        json: {
          tiles: [origin + '/test/{z}/{x}/{y}.pbf'],
          maxzoom: 14,
          vector_layers: [{ id: 'transportation' }],
        },
      }),
    );
    let fail = true;
    const requested: string[] = [];
    let hold: Promise<void> | undefined;
    await page.route(origin + '/test/**', async (r) => {
      if (fail) return r.fulfill({ status: 503, body: '' });
      requested.push(r.request().url());
      await hold;
      await r.fulfill({ body: roadTile(), contentType: 'application/x-protobuf' });
    });
    await page.goto('/');
    await deviceCommand(page, 'Manage device routes…');
    const panel = page.getByRole('dialog');
    if (transport === 'usb')
      await selectOption(panel.getByLabel('Connection method', { exact: true }), 'usb');
    await panel.getByRole('button', { name: 'Connect device', exact: true }).click();
    await panel.getByRole('button', { name: 'Map for Park loop' }).click();
    await expect(panel.getByText(replacing ? /Installed map ·/ : 'No map installed')).toBeVisible();
    const slider = panel.getByRole('slider', { name: 'Coverage on each side' });
    await expect(slider).toHaveValue('300');
    await expect(panel.getByRole('alert')).toContainText('Could not read all map tiles');
    expect(peer.maps.get(id)?.length ?? 0).toBe(replacing ? 32 : 0);
    fail = false;
    await panel.getByRole('button', { name: 'Retry map preview' }).click();
    await expect(panel.getByRole('img', { name: /Route in blue/ })).toBeVisible();
    await expect(panel.getByText(/Starting the transfer removes/)).toHaveCount(replacing ? 1 : 0);
    const prepare = () => peer.calls.filter((c) => c.group === 66 && c.cmd === 2);
    expect(prepare()).toHaveLength(0);
    expect(peer.calls.filter((c) => c.group === 8 && c.cmd === 0 && c.op === 'read')).toHaveLength(1);
    const replace = panel.getByRole('button', {
      name: replacing ? 'Replace installed map' : 'Install map',
      exact: true,
    });
    await expect(replace).toBeEnabled();
    const initialRequests = requested.length;
    const preview = panel.getByRole('img', { name: /Route in blue/ });
    const roadPixels = () =>
      preview.evaluate((el) => {
        const canvas = el as HTMLCanvasElement;
        const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
        let count = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          // Gray-green roads, excluding the blue route and the pale coverage band.
          if (
            pixels[i + 3] > 128 &&
            pixels[i] >= 90 &&
            pixels[i] < 165 &&
            pixels[i + 1] > pixels[i] &&
            pixels[i + 1] - pixels[i] < 24
          )
            count++;
        }
        return count;
      });
    await expect.poll(roadPixels).toBeGreaterThan(0);
    const initialRoads = await roadPixels();
    await panel.getByRole('button', { name: 'Zoom in', exact: true }).click();
    await expect.poll(roadPixels).not.toBe(initialRoads);
    await panel.getByRole('button', { name: 'Fit route', exact: true }).click();
    await expect.poll(roadPixels).toBe(initialRoads);

    // A wider selection needs extra tiles. Supersede it while its requests are still pending.
    let release!: () => void;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await slider.press('End');
    await expect(slider).toHaveValue('1000');
    await expect.poll(roadPixels).toBeGreaterThan(initialRoads);
    await expect(replace).toBeDisabled();
    await expect.poll(() => requested.length).toBeGreaterThan(initialRequests);
    await slider.press('Home');
    await slider.press('ArrowRight');
    await expect(slider).toHaveValue('101');
    await expect.poll(roadPixels).toBeLessThan(initialRoads);
    const beforeNarrow = requested.length;
    await expect(replace).toBeEnabled();
    expect(requested.length).toBe(beforeNarrow);
    release();
    hold = undefined;
    expect(prepare()).toHaveLength(0);
    peer.rev++;
    await replace.click();
    await expect(panel.getByRole('alert')).toContainText('route list changed');
    expect(prepare()).toHaveLength(0);
    peer.lose = 'write';
    await replace.click();
    await panel.getByRole('button', { name: 'Reconnect and continue' }).click();
    await expect(panel.getByText('Map installed for Park loop')).toBeVisible();
    expect(prepare()).toHaveLength(1);
    expect(prepare()[0].fields).toMatchObject({ route_id: id, source_rte_crc32: crc });
    const installed = peer.maps.get(id)!;
    validatePack(installed, crc);
    // This fixture's final 101 m corridor is wholly within the tile northeast of (0,0).
    const expected = new MapPack(
      new Corridor(
        [
          [0.008, 0.01],
          [0.013, 0.013],
        ],
        101,
      ),
      8192,
    );
    const tileWidth = 360 / 2 ** 14;
    const latAt = (degrees: number) => (Math.atan(Math.sinh((degrees * Math.PI) / 180)) * 180) / Math.PI;
    const roadLat = latAt(tileWidth / 2);
    expected.addLine(
      [
        [0, roadLat],
        [tileWidth, roadLat],
      ],
      1,
      [0, 0, tileWidth, latAt(tileWidth)],
    );
    expect(installed).toEqual(expected.encode(crc));
    expect(peer.items).toHaveLength(1);
    expect(peer.routes.get(id)).toEqual(bytes);
  });
}
