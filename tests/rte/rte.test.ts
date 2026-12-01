import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import chinese from '../../src/i18n/zh-CN.rte.json' with { type: 'json' };
import { english } from '../../src/i18n/en-US.rte';
import { loadProject, saveProject } from '../../src/files/project';
import { simplifyGeometry } from '../../src/rte/processing';
import { readRte, writeRte, prepareRte, validateForRte, RteError } from '../../src/rte';
import { readSections, writeSections, fileCrc, viewOf } from '../../src/rte/wire';
import { readCbor, writeCbor, type Value } from '../../src/rte/cbor';
import {
  elevLayout,
  geomLayout,
  indexLayout,
  pack,
  unpack,
  indexBlocks,
  type Geometry,
} from '../../src/rte/records';

/** Normative Appendix B, TRL-X/route-specification @ 4717071435e0d6d656ea40775eeb502bbafa2317. */
const vector = (id: string) => new Uint8Array(readFileSync(new URL(`./vectors/${id}.rte`, import.meta.url)));

describe('RTE 1.0', () => {
  test('both diagnostic catalogs cover the same keys and interpolation parameters', () => {
    expect(Object.keys(chinese).sort()).toEqual(Object.keys(english).sort());
    const tokens = (template: string) => (template.match(/\{\w+\}/g) ?? []).sort();
    for (const key of Object.keys(english) as (keyof typeof english)[]) {
      expect(tokens(chinese[key]), key).toEqual(tokens(english[key]));
    }
  });

  test('formats nested labels and preserves station names containing placeholder syntax', () => {
    const doc = readRte(vector('c'));
    doc.stations[1].name = '{label}';
    doc.stations[1].anchor = null;
    const stationLabel = chinese['field.namedStation'].replace('{name}', '{label}');
    expect(() => validateForRte(doc)).toThrow(
      expect.objectContaining({
        message: 'Anchor station “{label}” to a route segment.',
        messageZh: chinese['compiler.anchorRequired'].replace('{label}', stationLabel),
        target: { type: 'station', id: doc.stations[1].id },
      }),
    );
  });

  test.each(['a', 'b', 'c'])('Appendix B vector %s survives a project save and reopen', (id) => {
    const bytes = vector(id);
    const doc = readRte(bytes);
    expect(doc.rte?.distanceDm).toEqual([0, 10000, 20000]);
    expect(doc.elevation.map((e) => e.height)).toEqual([100, 120, 90, 140]);
    expect(doc.elevation[1].anchor).toEqual({ vertexId: doc.vertices[0].id, fraction: 0.5 });
    const expected = [undefined, id === 'c' ? 420 : undefined, id === 'a' ? undefined : 900];
    const reopened = loadProject(saveProject(doc));
    expect(reopened.stations.map((station) => station.plannedArrivalElapsedS)).toEqual(expected);
    expect(writeRte(reopened)).toEqual(bytes);
    const processed = readRte(prepareRte(reopened).bytes);
    expect(processed.stations.map((station) => station.plannedArrivalElapsedS)).toEqual(expected);
  });

  test.each([0, -1, null, true, '900'])('rejects an invalid stage arrival %j in META', (value) => {
    const sections = readSections(vector('c'));
    const root = readCbor(sections.META) as Map<number, Value>;
    const stages = root.get(4) as Map<number, Value>[];
    stages[1].set(4, value);
    sections.META = writeCbor(root);
    expect(() => readRte(writeSections(sections))).toThrow(/Planned arrival in seconds/);
  });

  test.each([0, 1, 2, 3])('verifies stage summary key %i independently of an arrival target', (key) => {
    const sections = readSections(vector('c'));
    const root = readCbor(sections.META) as Map<number, Value>;
    const [stage] = root.get(4) as Map<number, Value>[];
    stage.set(key, (stage.get(key) as number) + 1);
    sections.META = writeCbor(root);
    expect(() => readRte(writeSections(sections))).toThrow(/Stage summaries/);
  });

  test('keeps arrivals on stage ends and checks their order across gaps after moving a station', () => {
    const doc = readRte(vector('c'));
    const cp = doc.stations[1];
    cp.id = 'checkpoint';
    // Inserting the boundary after CP1 creates a gap between the two official targets.
    doc.stations.unshift({
      ...cp,
      id: 'other',
      name: 'Aid',
      anchor: { vertexId: 'v2', fraction: 0.5 },
      plannedArrivalElapsedS: undefined,
    });
    const bytes = writeRte(doc);
    expect(readRte(bytes).stations.map((s) => [s.name, s.plannedArrivalElapsedS])).toEqual([
      ['Start', undefined],
      ['CP1', 420],
      ['Aid', undefined],
      ['Finish', 900],
    ]);
    const sections = readSections(bytes);
    const root = readCbor(sections.META) as Map<number, Value>;
    const stages = root.get(4) as Map<number, Value>[];
    for (const seconds of [419, 420]) {
      stages[2].set(4, seconds);
      sections.META = writeCbor(root);
      expect(() => readRte(writeSections(sections))).toThrow(/stage 3 must be later/);
    }
    const aid = doc.stations[0];
    aid.plannedArrivalElapsedS = 600;
    aid.anchor = { vertexId: 'v1', fraction: 0.5 };
    expect(() => prepareRte(doc)).toThrow(
      expect.objectContaining({ target: { type: 'station', id: cp.id } }),
    );
    expect(loadProject(saveProject(doc)).stations).toEqual(doc.stations);
  });

  test('enforces arrival eligibility and the positive u32 range at export', () => {
    const doc = readRte(vector('a'));
    const finish = doc.stations.at(-1)!;
    finish.plannedArrivalElapsedS = 0xffffffff;
    expect(readRte(writeRte(doc)).stations.at(-1)?.plannedArrivalElapsedS).toBe(0xffffffff);
    for (const value of [0, -1, 1.5, 0x100000000]) {
      finish.plannedArrivalElapsedS = value;
      expect(() => writeRte(doc)).toThrow(
        expect.objectContaining({ target: { type: 'station', id: finish.id } }),
      );
    }
    delete finish.plannedArrivalElapsedS;
    doc.stations[0].plannedArrivalElapsedS = 1;
    expect(() => writeRte(doc)).toThrow(/Only a stage end/);
    delete doc.stations[0].plannedArrivalElapsedS;
    doc.stations[1].boundary = false;
    doc.stations[1].plannedArrivalElapsedS = 1;
    expect(() => writeRte(doc)).toThrow(/Only a stage end/);
  });

  test('retains noncanonical GIDX blocks and original geometry/elevation distances after renaming', () => {
    const sections = readSections(vector('a'));
    const geom = unpack(sections.GEOM, geomLayout) as Geometry[];
    // A simplified representation may greatly underestimate true traversed distance.
    geom[1][1] = 11;
    geom[2][1] = 22;
    sections.GEOM = pack(geom, geomLayout);
    sections.GIDX = pack(indexBlocks(geom, [2, 2]), indexLayout);
    const doc = readRte(writeSections(sections));
    doc.name += ' renamed';
    const result = readSections(writeRte(doc));
    for (const type of ['GIDX', 'GEOM', 'ELEV'] as const) expect(result[type]).toEqual(sections[type]);
    expect(readRte(writeRte(doc)).stations).toEqual(doc.stations);
  });

  test('editing elevation and adding an interior boundary retains independent sampling and inserts both nodes', () => {
    const doc = readRte(vector('b'));
    doc.stations.push({
      id: 'new CP',
      name: 'Aid',
      kind: 'cp',
      boundary: true,
      anchor: { vertexId: doc.vertices[1].id, fraction: 0.6 },
      location: { lat: 1, lon: -2 },
    });
    doc.elevation[1].height = -0.05;
    const result = readRte(writeRte(doc));
    expect(result.rte?.distanceDm).toEqual([0, 10000, 16000, 20000]);
    expect(result.elevation.map((s) => s.height)).toEqual([100, -0.1, 90, 120, 140]);
    expect(result.stations.find((s) => s.name === 'Aid')?.location).toEqual({ lat: 1, lon: -2 });
  });

  test('compiler derives distance after geometry changes and crosses the antimeridian on the short arc', () => {
    const doc = readRte(vector('c'));
    delete doc.rte;
    doc.vertices[0].lon = 179;
    doc.vertices[1].lon = -179;
    doc.vertices[2].lon = -178;
    doc.stations.push({
      id: 'extra',
      name: 'Dateline',
      kind: 'poi',
      boundary: true,
      anchor: { vertexId: doc.vertices[0].id, fraction: 0.5 },
    });
    const next = readRte(writeRte(doc));
    expect(next.vertices.some((v) => v.lon === -180)).toBe(true);
    expect(next.rte?.distanceDm?.at(-1)).toBeGreaterThan(3000000);
    expect(next.stations.find((s) => s.name === 'Dateline')?.location?.lon).toBe(-180);
  });

  test('allows incomplete editing but identifies the sample blocking RTE generation', () => {
    const doc = readRte(vector('c'));
    doc.elevation[1].height = null;
    expect(() => validateForRte(doc)).toThrow(/sample 2/);
    try {
      writeRte(doc);
      throw Error('unreachable');
    } catch (e) {
      expect(e).toBeInstanceOf(RteError);
      expect((e as RteError).messageZh).toBe(chinese['compiler.missingHeight'].replace('{number}', '2'));
      expect((e as RteError).target).toEqual({ type: 'sample', index: 1 });
    }
  });

  test('reports editor selections for invalid coordinates and detached stations', () => {
    const route = readRte(vector('b'));
    const station = route.stations[1];
    station.anchor = null;
    expect(() => validateForRte(route)).toThrow(
      expect.objectContaining({
        target: { type: 'station', id: station.id },
      }),
    );
    route.vertices[1].lat = 91;
    expect(() => validateForRte(route)).toThrow(
      expect.objectContaining({
        target: { type: 'vertex', id: route.vertices[1].id },
      }),
    );
  });

  test('each colliding elevation sample reports its editable index', () => {
    const route = readRte(vector('c'));
    route.elevation.push({ ...route.elevation[0], height: 1 });
    expect(() => validateForRte(route)).toThrow(
      expect.objectContaining({
        target: { type: 'sample', index: 4 },
      }),
    );
  });

  test('strict export offers a precision retry and the optional export takes the nearest original sample', () => {
    const doc = readRte(vector('b'));
    doc.rte!.distanceDm = [0, 1024, 2048];
    const first = doc.vertices[0].id;
    doc.elevation[1] = { anchor: { vertexId: first, fraction: 0.5 + 1 / 4096 }, height: 125 };
    doc.elevation.push({ anchor: { vertexId: first, fraction: 0.5 - 1 / 8192 }, height: 110 });
    const before = structuredClone(doc);
    expect(() => writeRte(doc)).toThrow(
      expect.objectContaining({
        canResample: true,
        target: { type: 'sample', index: 4 },
      }),
    );
    const output = readRte(writeRte(doc, { resampleElevation: true }));
    expect(output.elevation.map((s) => s.height)).toEqual([100, 110, 90, 140]);
    expect(doc).toEqual(before);
    // For an exact tie the earlier position wins regardless of editor array order.
    doc.elevation[4].anchor.fraction = 0.5 - 1 / 4096;
    doc.elevation.reverse();
    expect(readRte(writeRte(doc, { resampleElevation: true })).elevation[1].height).toBe(110);
  });

  test('resampling keeps the true endpoint height even when a nearby sample is nearer its device bin', () => {
    const doc = readRte(vector('c'));
    delete doc.rte;
    doc.vertices = [
      { id: 'origin', lat: 0, lon: 0 },
      { id: 'end', lat: 0, lon: ((10.043 / 6371008.8) * 180) / Math.PI },
    ];
    const origin = { vertexId: 'origin', fraction: 0 };
    const end = { vertexId: 'end', fraction: 0 };
    doc.stations = [
      { ...doc.stations[0], anchor: origin },
      { ...doc.stations.at(-1)!, anchor: end },
    ];
    doc.elevation = [
      { anchor: origin, height: 10 },
      { anchor: { vertexId: 'origin', fraction: 10.001 / 10.043 }, height: 50 },
      { anchor: end, height: 20 },
    ];
    expect(() => writeRte(doc)).toThrow(expect.objectContaining({ canResample: true }));
    const output = readRte(writeRte(doc, { resampleElevation: true }));
    expect(output.rte!.distanceDm).toEqual([0, 100]);
    expect(output.elevation.map((s) => s.height)).toEqual([10, 20]);
  });

  test('even optional resampling rejects conflicting measurements at identical positions and missing data', () => {
    const doc = readRte(vector('c'));
    const near = { vertexId: doc.vertices[0].id, fraction: 0.50001 };
    doc.elevation.push({ anchor: near, height: 119 });
    doc.elevation.push({ anchor: near, height: 118 });
    for (const resampleElevation of [false, true]) {
      expect(() => writeRte(doc, { resampleElevation })).toThrow(
        expect.objectContaining({
          canResample: false,
          target: { type: 'sample', index: 5 },
        }),
      );
    }
    doc.elevation[5].height = null;
    expect(() => writeRte(doc)).toThrow(
      expect.objectContaining({ canResample: false, target: { type: 'sample', index: 5 } }),
    );
  });

  test('maintains full unsigned 32-bit station IDs through field edits', () => {
    const doc = readRte(vector('a'));
    for (let i = 0; i < doc.stations.length; i++)
      doc.stations[i].id = String(4294967295 - doc.stations.length + i + 1);
    const roundTrip = readRte(writeRte(doc));
    expect(roundTrip.stations.map((s) => s.id)).toEqual(doc.stations.map((s) => s.id));
    roundTrip.stations[1].name = 'renamed CP';
    expect(readRte(writeRte(roundTrip)).stations).toEqual(roundTrip.stations);
  });

  test('assigns endpoint POI IDs around imported start and finish IDs', () => {
    const doc = readRte(vector('a'));
    for (let i = 0; i < doc.stations.length; i++) doc.stations[i].id = String((i + 1) * 1000);
    const start = doc.stations[0];
    const finish = doc.stations.at(-1)!;
    doc.stations.push(
      { ...start, kind: 'poi', boundary: false, id: 'start aid', name: 'Start aid' },
      { ...finish, kind: 'poi', boundary: false, id: 'finish aid', name: 'Finish aid' },
    );
    const output = readRte(writeRte(doc));
    expect(output.stations[0].id).toBe(start.id);
    expect(output.stations.at(-1)!.id).toBe(finish.id);
    expect(output.stations).toHaveLength(doc.stations.length);
  });

  test('ignores validated META extensions and rejects reserved keys', () => {
    const sections = readSections(vector('a'));
    const root = readCbor(sections.META) as Map<number, Value>;
    root.set(128, new Map([[3, 'extension data']]));
    sections.META = writeCbor(root);
    expect(writeRte(readRte(writeSections(sections)))).toEqual(vector('a'));
    root.set(5, new Map());
    sections.META = writeCbor(root);
    expect(() => readRte(writeSections(sections))).toThrow(/reserved key 5/);
  });

  test('distinguishes ignorable and critical sections after whole-file CRC validation', () => {
    // Add a fifth entry and shift the four known sections to their new aligned positions.
    const original = vector('c');
    const data = new Uint8Array(original.length + 21);
    data.set(original.subarray(0, 106));
    const view = viewOf(data);
    view.setUint16(12, 5, true);
    view.setUint32(8, data.length, true);
    for (let i = 18; i < 106; i += 22) view.setUint32(i + 6, view.getUint32(i + 6, true) + 20, true);
    data.set(original.subarray(108), 128);
    data.set(new TextEncoder().encode('INFO'), 106);
    view.setUint32(112, data.length - 1, true);
    view.setUint32(116, 1, true);
    view.setUint32(14, fileCrc(data), true);
    expect(writeRte(readRte(data))).toEqual(original);
    view.setUint16(110, 1, true);
    view.setUint32(14, fileCrc(data), true);
    expect(() => readRte(data)).toThrow(/critical section INFO/);
    data[data.length - 1] = 1;
    expect(() => readRte(data)).toThrow(/checksum/);
  });

  test('validates cumulative heights and index bounds even when the checksum is valid', () => {
    const sections = readSections(vector('c'));
    viewOf(sections.ELEV).setUint32(24, 3, true);
    expect(() => readRte(writeSections(sections))).toThrow(/cumulative ascent/);
    sections.ELEV = readSections(vector('c')).ELEV;
    viewOf(sections.GIDX).setInt32(28, 5, true);
    expect(() => readRte(writeSections(sections))).toThrow(/GIDX/);
  });
});

describe('export processing', () => {
  const unprocessed = { intervalM: 0, toleranceM: 0, smoothingM: 0 } as const;

  test('disabling processing preserves reference vectors byte for byte', () => {
    for (const id of ['a', 'b', 'c']) {
      const original = vector(id);
      expect(prepareRte(readRte(original), unprocessed).bytes).toEqual(original);
    }
  });

  test('samples off-grid boundaries from the continuous project profile and keeps geometry independent', () => {
    const doc = readRte(vector('b'));
    doc.rte!.distanceDm = [0, 100, 200];
    doc.vertices.forEach((v, i) => {
      v.lat = 0;
      v.lon = i * 0.00009;
    });
    const first = doc.vertices[0].id;
    doc.stations = doc.stations.filter((s) => s.kind === 'start' || s.kind === 'finish');
    doc.stations.push({
      ...doc.stations[0],
      id: '11',
      kind: 'cp',
      anchor: { vertexId: first, fraction: 0.73 },
      name: 'Off-grid CP',
    });
    doc.elevation = [
      { anchor: { vertexId: first, fraction: 0 }, height: 0 },
      { anchor: { vertexId: first, fraction: 0.729 }, height: 10 },
      { anchor: { vertexId: first, fraction: 0.733 }, height: 2 },
      { anchor: { vertexId: doc.vertices.at(-1)!.id, fraction: 0 }, height: 12 },
    ];
    const before = structuredClone(doc);
    const source = prepareRte(doc, unprocessed);
    expect(source.preview.shared).toEqual([{ meters: 7.3, height: 10 }]);
    const processed = prepareRte(doc, { intervalM: 10, toleranceM: 2, smoothingM: 0 });
    const sections = readSections(processed.bytes);
    const heights = unpack(sections.ELEV, elevLayout);
    expect(heights.map((row) => row[0])).toEqual([0, 73, 100, 200]);
    expect(heights[1][1]).toBe(80);
    expect(processed.preview).toMatchObject({
      vertices: 3,
      samples: heights.length,
      stages: 2,
      ascentM: heights.at(-1)![2] / 10,
    });
    expect(readRte(processed.bytes).rte!.distanceDm).toEqual([0, 73, 200]);
    expect(doc).toEqual(before);
  });

  test('integrates a distance-weighted window and clips both ends', () => {
    const doc = readRte(vector('c'));
    doc.rte!.distanceDm = [0, 50, 200];
    doc.stations = doc.stations.filter((s) => s.kind === 'start' || s.kind === 'finish');
    doc.elevation = doc.vertices.map((v, i) => ({
      anchor: { vertexId: v.id, fraction: 0 },
      height: [0, 10, 0][i],
    }));
    const { bytes, preview } = prepareRte(doc, { intervalM: 10, smoothingM: 10, toleranceM: 0 });
    expect(readRte(bytes).elevation.map((s) => s.height)).toEqual([5, 6.7, 1.7]);
    expect(preview.ascentM).toBe(1.7);
    doc.elevation[1].height = null;
    expect(() => prepareRte(doc, { intervalM: 20, smoothingM: 30, toleranceM: 2 })).toThrow(
      /missing height/i,
    );
  });

  test('simplification preserves an out-and-back with coincident endpoints and antimeridian crossings', () => {
    const geom: Geometry[] = [
      [0, 1799999000, 0],
      [0, -1800000000, 100],
      [0, -1799999000, 200],
      [0, -1800000000, 300],
      [0, 1799999000, 400],
    ];
    expect(simplifyGeometry(geom, new Set([0, 400]), 2).map((n) => n[2])).toEqual([0, 200, 400]);
    expect(simplifyGeometry(geom, new Set([0, 100, 400]), 2).map((n) => n[2])).toContain(100);
  });
});
