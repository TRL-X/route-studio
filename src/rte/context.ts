import { msg } from './messages';
import { check, integer, UINT, MAX_NODES, limit } from './check';

/** Only imported, still-valid device-specific information; safe to serialize as JSON. */
export interface RteContext {
  distanceDm?: number[];
  indexBlockSizes?: number[];
}

function record(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

export function validateRteContext(input: unknown, vertexCount: number): asserts input is RteContext {
  check(record(input), msg('context.invalidContext'));
  const { distanceDm, indexBlockSizes } = input;
  if (distanceDm !== undefined) {
    check(
      Array.isArray(distanceDm) && distanceDm.length === vertexCount && vertexCount >= 2,
      msg('context.distanceCount'),
    );
    limit(vertexCount <= MAX_NODES, msg('context.vertexLimit'));
    let previous = -1;
    for (const value of distanceDm) {
      previous = integer(value, previous + 1, UINT, msg('field.referenceDistance'));
    }
    check(distanceDm[0] === 0, msg('context.distanceOrigin'));
  }
  if (indexBlockSizes !== undefined) {
    check(
      distanceDm !== undefined && Array.isArray(indexBlockSizes) && indexBlockSizes.length < vertexCount,
      msg('context.invalidIndex'),
    );
    let segments = 0;
    for (const count of indexBlockSizes)
      segments += integer(count, 2, 129, msg('field.indexBlockNodeCount')) - 1;
    check(segments === vertexCount - 1, msg('context.indexCoverage'));
  }
}
