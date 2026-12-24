import type { BlockHeader } from './adapter.js';

export interface RpcTransaction {
  readonly hash: string;
  readonly from: string;
  readonly to?: string | null;
  readonly value: string;
}

export interface RpcBlock {
  readonly number: string;
  readonly hash: string;
  readonly parentHash: string;
  readonly timestamp: string;
  /** Only the hashes, unless asked for more. */
  readonly transactions: readonly (string | RpcTransaction)[];
}

export function toHeader({ number, hash, parentHash, timestamp }: RpcBlock): BlockHeader {
  return {
    number: BigInt(number),
    hash: hash.toLowerCase(),
    parentHash: parentHash.toLowerCase(),
    parentNumber: BigInt(number) - 1n,
    time: new Date(Number(BigInt(timestamp)) * 1000),
  };
}

export function toHex(height: bigint): string {
  return `0x${height.toString(16)}`;
}

/** Also `true` without a height, as from a node that has no such block yet. */
export function isBelow(height: unknown, atLeast: bigint): boolean {
  if (height === undefined || height === null) return true;
  return typeof height === 'string' && height.startsWith('0x') && BigInt(height) < atLeast;
}
