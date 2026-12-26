import { BoundedMap } from './bounded-map.js';
import type { BlockHeader, BlockId, HeaderLookup } from './families/adapter.js';

/** More than an hour of the fastest chain, so that a chain that stops being final fits in. */
const KEPT_HEIGHTS = 20_000;

/** The block that was read last at each height, and the one that the next block is built on. */
export class KnownHeaders implements HeaderLookup {
  private readonly headers = new BoundedMap<bigint, BlockHeader>(KEPT_HEIGHTS);
  private readonly parentHashes = new BoundedMap<bigint, string>(KEPT_HEIGHTS);

  remember(header: BlockHeader): void {
    this.headers.set(header.number, header);
    this.parentHashes.set(header.parentNumber, header.parentHash);
  }

  headerAt(height: bigint): BlockHeader | undefined {
    return this.headers.get(height);
  }

  hashInNextBlock(height: bigint): string | undefined {
    return this.parentHashes.get(height);
  }

  isReplaced({ number, hash }: BlockId): boolean {
    return (this.hashInNextBlock(number) ?? hash) !== hash;
  }

  isParentReplaced({ parentNumber, parentHash }: BlockHeader): boolean {
    return (this.headers.get(parentNumber)?.hash ?? parentHash) !== parentHash;
  }
}
