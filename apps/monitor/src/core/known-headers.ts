import { LRUCache } from 'lru-cache';
import type { BlockHeader, BlockId, HeaderLookup } from './adapter.js';

/** More than an hour of the fastest chain, so that a chain that stops being final fits in. */
const KEPT_HEIGHTS = 20_000;

/** The block that was read last at each height, and the one that the next block is built on. */
export class KnownHeaders implements HeaderLookup {
  private readonly headers = new LRUCache<bigint, BlockHeader>({ max: KEPT_HEIGHTS });
  private readonly parentHashes = new LRUCache<bigint, string>({ max: KEPT_HEIGHTS });

  remember(header: BlockHeader): void {
    this.headers.set(header.number, header);
    this.parentHashes.set(header.parentNumber, header.parentHash);
  }

  headerAt(height: bigint): BlockHeader | undefined {
    return this.headers.peek(height);
  }

  hashInNextBlock(height: bigint): string | undefined {
    return this.parentHashes.peek(height);
  }

  isReplaced({ number, hash }: BlockId): boolean {
    return (this.hashInNextBlock(number) ?? hash) !== hash;
  }

  isParentReplaced({ parentNumber, parentHash }: BlockHeader): boolean {
    return (this.headers.peek(parentNumber)?.hash ?? parentHash) !== parentHash;
  }
}
