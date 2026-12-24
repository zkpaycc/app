import {
  UnreadBlockError,
  type FamilyAdapter,
  type ScannedBlock,
  type WatchSet,
} from './families/adapter.js';

export interface WindowRead {
  readonly frames: readonly ScannedBlock[];
  /** Set when the block after `frames` could not be read. */
  readonly failure: UnreadBlockError | null;
}

export function minHeight(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/** Reads windows of blocks the same way from every kind of adapter. */
export class BlockReader {
  constructor(
    private readonly adapter: FamilyAdapter,
    private readonly watch: WatchSet,
  ) {}

  /** Reads `[from..to]` up to the first block that cannot be read. */
  async readWindow(from: bigint, to: bigint): Promise<WindowRead> {
    await this.watch.syncSinceLast?.();
    try {
      const frames =
        this.adapter.fetchWindow !== undefined
          ? await this.fetchWindowOrFirstBlock(this.adapter.fetchWindow.bind(this.adapter), from, to)
          : [await this.scanBlock(from)];
      const read: ScannedBlock[] = [];
      for (const frame of frames) {
        if (frame === null) {
          const height = (read.at(-1)?.header.number ?? from - 1n) + 1n;
          return { frames: read, failure: new UnreadBlockError(height, false, 'null_block_response') };
        }
        read.push(frame);
      }
      return { frames: read, failure: null };
    } catch (err) {
      if (err instanceof UnreadBlockError) return { frames: [], failure: err };
      if (this.adapter.sparseBlockHeights === true) throw err;
      return { frames: [], failure: new UnreadBlockError(from, false, err) };
    }
  }

  /** Reads `[from..to]`, moving `to` up as far as `limit` while the heights turn out to hold no block. */
  async readPastSkippedHeights(from: bigint, to: bigint, limit: bigint): Promise<WindowRead> {
    let end = to;
    for (;;) {
      const read = await this.readWindow(from, end);
      if (read.failure !== null || read.frames.length > 0 || end >= limit) return read;
      end = minHeight(end + (end - from + 1n), limit);
    }
  }

  /**
   * Tells a bad block from a provider outage. The newest block is tried as well, since bad ones can
   * follow each other. A block that was read in part counts as read.
   */
  async canReadBlockAfter(blockNumber: bigint, tipHeight: bigint): Promise<boolean> {
    for (const height of new Set([blockNumber + 1n, tipHeight])) {
      if (await this.canReadBlock(height, tipHeight)) return true;
    }
    return false;
  }

  private async canReadBlock(height: bigint, tipHeight: bigint): Promise<boolean> {
    try {
      const { frames, failure } = await this.readPastSkippedHeights(height, height, tipHeight);
      if (failure === null) return frames.length > 0;
      return frames.length > 0 || failure.readable !== null || failure.laterBlockRead;
    } catch {
      return false;
    }
  }

  private async fetchWindowOrFirstBlock(
    fetchWindow: NonNullable<FamilyAdapter['fetchWindow']>,
    from: bigint,
    to: bigint,
  ): Promise<readonly (ScannedBlock | null)[]> {
    try {
      return await fetchWindow(from, to, this.watch);
    } catch (err) {
      if (this.adapter.sparseBlockHeights === true || err instanceof UnreadBlockError) throw err;
      const [first] = await fetchWindow(from, from, this.watch);
      return [first ?? null];
    }
  }

  private async scanBlock(height: bigint): Promise<ScannedBlock | null> {
    const header = await this.adapter.block(height);
    if (header === null) return null;
    const candidates = (await this.adapter.scan?.(header, this.watch)) ?? [];
    const sweepFacts = (await this.adapter.sweepFacts?.(header, this.watch)) ?? [];
    return { header, candidates, sweepFacts };
  }
}
