import type { CallOptions } from './provider-pool.js';

/** Has the next provider asked when one is below `atLeast`, and takes the highest when all are. */
export function reachesHeight(
  atLeast: bigint,
): Pick<CallOptions<bigint>, 'isInconclusive' | 'best'> {
  return { isInconclusive: (height) => height < atLeast, best: highest };
}

function highest(heights: readonly bigint[]): bigint {
  return heights.reduce((a, b) => (a > b ? a : b));
}
