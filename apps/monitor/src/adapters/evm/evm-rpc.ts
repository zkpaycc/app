import { isHex } from 'viem';
import type { BlockHeader } from '../../core/adapter.js';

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

export function toQuantity(answer: unknown): bigint {
  if (!isHex(answer)) throw new Error('The node did not answer with a number');
  return BigInt(answer);
}
