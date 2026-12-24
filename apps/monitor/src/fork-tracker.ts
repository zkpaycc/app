import type { BlockHeader } from './families/adapter.js';

const KEPT_HEIGHTS = 256n;

interface Seen {
  /** Of the block that was read at this height. */
  hash?: string;
  /** The hash that the block built on this height names as its parent. */
  namedByChild?: string;
}

/** Compares the blocks that were read lately with the parents their children name, in any order. */
export class ForkTracker {
  private readonly heights = new Map<bigint, Seen>();
  private highest = 0n;

  /** Whether a block read before is built on another block at this height. */
  isReplaced({ number, hash }: BlockHeader): boolean {
    const namedByChild = this.heights.get(number)?.namedByChild;
    return namedByChild !== undefined && namedByChild !== hash;
  }

  /** Returns whether the block that was read at the parent's height is not the parent. */
  add({ number, hash, parentNumber, parentHash }: BlockHeader): boolean {
    this.at(number).hash = hash;
    const parent = this.at(parentNumber);
    parent.namedByChild = parentHash;
    this.forgetOld(number);
    return parent.hash !== undefined && parent.hash !== parentHash;
  }

  private at(height: bigint): Seen {
    const seen = this.heights.get(height) ?? {};
    this.heights.set(height, seen);
    return seen;
  }

  private forgetOld(number: bigint): void {
    if (number <= this.highest) return;
    this.highest = number;
    for (const height of this.heights.keys()) {
      if (height < number - KEPT_HEIGHTS) this.heights.delete(height);
    }
  }
}
