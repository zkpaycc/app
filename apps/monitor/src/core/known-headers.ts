import { LRUCache } from 'lru-cache';
import type { BlockHeader, BlockId } from './adapter.js';

/** More than an hour of the fastest chain. */
const KEPT_HEIGHTS = 20_000;

export class KnownHeaders {
  private readonly hashes = new LRUCache<bigint, string>({ max: KEPT_HEIGHTS });
  private readonly parentHashes = new LRUCache<bigint, string>({ max: KEPT_HEIGHTS });

  remember(header: BlockHeader): void {
    this.hashes.set(header.number, header.hash);
    this.parentHashes.set(header.parentNumber, header.parentHash);
  }

  hashInNextBlock(height: bigint): string | undefined {
    return this.parentHashes.peek(height);
  }

  isReplaced({ number, hash }: BlockId): boolean {
    return (this.hashInNextBlock(number) ?? hash) !== hash;
  }

  isParentReplaced({ parentNumber, parentHash }: BlockHeader): boolean {
    return (this.hashes.peek(parentNumber) ?? parentHash) !== parentHash;
  }
}
