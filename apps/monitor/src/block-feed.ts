import type { StructuredLogger } from '@app/domain';
import type { BlockCursor } from './block-cursor.js';
import type { BlockQueue } from './block-queue.js';
import type { BlockScanner, ScannedBlock } from './families/adapter.js';

/** Further behind than this, the blocks in between are left out to be at the tip again. */
const MAX_BLOCKS_BEHIND = 1_000n;
/** After this long without a new block the node may be stuck, so the others are asked too. */
const STALLED_AFTER_MS = 60_000;

export interface BlockFeedOptions {
  readonly scanner: BlockScanner;
  readonly queue: BlockQueue;
  readonly cursor: BlockCursor;
  readonly logger: StructuredLogger;
  /** How many blocks a reorg can replace. */
  readonly reorgWindow: bigint;
  /** Where a network without a cursor starts. The tip when left out. */
  readonly firstBlock?: bigint | undefined;
}

/**
 * Puts every new height on the queue and never waits for a block to be read. The cursor stays in
 * front of a height that is neither queued nor streamed yet, so a restart goes on from there.
 */
export class BlockFeed {
  private advancedAt = -Infinity;
  private hasStarted = false;
  /** What the open stream delivered since it last left out a block. */
  private streamed: { readonly after: bigint; readonly through: bigint } | undefined;

  constructor(private readonly options: BlockFeedOptions) {}

  /** Queues the heights up to the tip, or only those that an open stream left out. */
  async poll(): Promise<void> {
    const { streamed } = this;
    const { firstBlock, reorgWindow } = this.options;
    const cursor = await this.options.cursor.read();
    const tip = streamed?.through ?? (await this.readTip(cursor));
    const lastMissing = streamed?.after ?? tip;
    const start =
      cursor === undefined
        ? (firstBlock ?? tip) - 1n
        : await this.startNear(cursor, lastMissing, tip);
    const isRestart = !this.hasStarted && cursor !== undefined;
    // After a restart, a reorg may have replaced the last blocks unseen.
    const after = isRestart ? lower(start, reorgWindow) : start;
    const reached = await this.queueBetween(after, lastMissing);
    await this.moveTo(reached < lastMissing ? reached : tip);
    this.hasStarted = true;
  }

  addStreamed({ header: { number, parentNumber } }: ScannedBlock): void {
    const { streamed } = this;
    const after = streamed?.through === parentNumber ? streamed.after : parentNumber;
    this.streamed = { after, through: number };
  }

  endStream(): void {
    this.streamed = undefined;
  }

  /** Where a stream can go on. After a stop or an outage it starts at the present instead. */
  async resumeAfter(): Promise<bigint | undefined> {
    return this.isStalled ? undefined : this.options.cursor.read();
  }

  private get isStalled(): boolean {
    return performance.now() - this.advancedAt > STALLED_AFTER_MS;
  }

  private readTip(cursor = 0n): Promise<bigint> {
    return this.options.scanner.tip(cursor + (this.isStalled ? 1n : 0n));
  }

  /** Returns the height up to which every block is on the queue. */
  private async queueBetween(after: bigint, tip: bigint): Promise<bigint> {
    const { queue } = this.options;
    const room = MAX_BLOCKS_BEHIND - BigInt(await queue.countUnread());
    const through = tip - after > room ? after + room : tip;
    if (through <= after) return after;
    const heights = await this.listHeights(after + 1n, through);
    await queue.add(heights.map((height) => ({ number: height })));
    return heights.at(-1) ?? after;
  }

  /** Blocks above the tip were queued because a node was wrong, and count as not queued. */
  private async startNear(cursor: bigint, lastMissing: bigint, tip: bigint): Promise<bigint> {
    const behind = tip - cursor;
    const isNear = behind >= -MAX_BLOCKS_BEHIND && behind <= MAX_BLOCKS_BEHIND;
    const isComplete = behind >= 0n && cursor >= lastMissing;
    if (isNear || isComplete) return behind < 0n ? tip : cursor;

    if (behind < 0n) await this.options.queue.clear();
    const oldestWanted = lower(tip, MAX_BLOCKS_BEHIND);
    const start = oldestWanted < lastMissing ? oldestWanted : lastMissing;
    this.options.logger.warn('monitor_jumped', {
      from: cursor.toString(10),
      to: start.toString(10),
    });
    await this.moveTo(start);
    return start;
  }

  private async listHeights(from: bigint, to: bigint): Promise<readonly bigint[]> {
    const { scanner } = this.options;
    if (scanner.listHeights !== undefined) return scanner.listHeights(from, to);
    return Array.from({ length: Number(to - from) + 1 }, (_, i) => from + BigInt(i));
  }

  private async moveTo(height: bigint): Promise<void> {
    const { cursor } = this.options;
    const previous = await cursor.read();
    if (height === previous) return;
    await cursor.save(height);
    if (previous === undefined || height > previous) this.advancedAt = performance.now();
  }
}

function lower(height: bigint, distance: bigint): bigint {
  return height > distance ? height - distance : 0n;
}
