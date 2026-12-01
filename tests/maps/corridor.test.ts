import { expect, test } from 'vitest';
import { MapPack, validatePack } from '../../src/maps/armp';
import { Corridor, type XY, type Box } from '../../src/maps/corridor';

const world: Box = [-180, -85, 180, 85];
test.each([100, 300, 375, 1000])('clips roads to a %i m radius across signed grid edges', (radius) => {
  const route: XY[] = [
    [-0.002, 0.001],
    [0.002, 0.001],
  ];
  const pack = new MapPack(new Corridor([...route, ...route.slice().reverse()], radius), 4096);
  pack.addLine(
    [
      [0, -0.1],
      [0, 0.1],
    ],
    2,
    world,
  );
  pack.addLine(
    [
      [-0.02, 0.03],
      [0.02, 0.03],
    ],
    1,
    world,
  );
  const lines: XY[][] = [];
  pack.forEachLine((west, south, vertices) =>
    lines.push(vertices.map(([x, y]) => [(west + x) / 1e7, (south + y) / 1e7])),
  );
  expect(lines.flat().every(([x]) => x === 0)).toBe(true);
  expect(Math.min(...lines.flat().map((p) => p[1]))).toBeCloseTo(0.001 - radius / 111195.08, 6);
  expect(Math.max(...lines.flat().map((p) => p[1]))).toBeCloseTo(0.001 + radius / 111195.08, 6);
  if (radius === 300) expect(lines).toHaveLength(3);
  const bytes = pack.encode(0xfedcba98);
  expect(() => validatePack(bytes, 0xfedcba98)).not.toThrow();
  expect(() => validatePack(bytes, 20)).toThrow();
  bytes[bytes.length - 1] ^= 1;
  expect(() => validatePack(bytes, 0xfedcba98)).toThrow();
});
test('keeps both sides of an antimeridian route in a small, sorted map', () => {
  const corridor = new Corridor([
    [179.999, 0],
    [-179.999, 0],
  ]);
  expect(corridor.cells.size).toBeLessThan(20);
  const pack = new MapPack(corridor, 4096);
  pack.addLine(
    [
      [179.997, 0],
      [180.001, 0],
    ],
    3,
    [179, -1, 180, 1],
  );
  pack.addLine(
    [
      [-180.001, 0],
      [-179.997, 0],
    ],
    3,
    [-180, -1, -179, 1],
  );
  const bytes = pack.encode(42);
  validatePack(bytes, 42);
  const v = new DataView(bytes.buffer);
  expect(v.getInt32(28, true)).toBe(-1800000000);
  expect(v.getUint32(20, true)).toBe(2);
});
test('blocks empty corridors, oversized output and routes beyond source coverage', () => {
  const pack = new MapPack(
    new Corridor([
      [0, 0],
      [0.001, 0],
    ]),
    24,
  );
  expect(() => pack.encode(1)).toThrow('mapEmpty');
  expect(() =>
    pack.addLine(
      [
        [0, 0],
        [0.001, 0],
      ],
      1,
      world,
    ),
  ).toThrow('mapSize');
  expect(
    () =>
      new Corridor([
        [0, 86],
        [1, 86],
      ]),
  ).toThrow('mapCoverage');
});

test.each([99, 1001, NaN, 100.5])('rejects an unsupported radius %s', (radius) => {
  expect(
    () =>
      new Corridor(
        [
          [0, 0],
          [0.001, 0],
        ],
        radius,
      ),
  ).toThrow('mapGeometry');
});
