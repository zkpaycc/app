import type { CallOptions } from './provider-pool.js';

export function reachesHeight(
  atLeast: bigint,
): Pick<CallOptions<bigint>, 'isInconclusive' | 'best'> {
  return { isInconclusive: (height) => height < atLeast, best: highest };
}

export function highest(heights: readonly bigint[]): bigint {
  return heights.reduce((a, b) => (a > b ? a : b));
}
