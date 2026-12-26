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

/** Puts every new height on the queue and never waits for a block to be read. */
export class BlockFeed {
  private advancedAt = Date.now();
  private hasStarted = false;
  /** Left out by a stream and not queued yet, because the nodes that list blocks lag behind it. */
  private gap: { readonly after: bigint; readonly through: bigint } | undefined;

  constructor(private readonly options: BlockFeedOptions) {}

  async poll(): Promise<void> {
    const { scanner, firstBlock, reorgWindow } = this.options;
    const cursor = await this.options.cursor.read();
    const isStalled = Date.now() - this.advancedAt > STALLED_AFTER_MS;
    const tip = await scanner.tip((cursor ?? 0n) + (isStalled ? 1n : 0n));
    const start =
      cursor === undefined ? (firstBlock ?? tip) - 1n : await this.startNear(tip, cursor);
    const isRestart = !this.hasStarted && cursor !== undefined;
    // After a restart, a reorg may have replaced the last blocks unseen.
    const after = isRestart ? lower(start, reorgWindow) : start;
    await this.moveTo(await this.queueBetween(after, tip));
    this.hasStarted = true;
  }

  /** Moves past a block that a stream delivered, and queues those it left out before it. */
  async passStreamed({ header: { number, parentNumber } }: ScannedBlock): Promise<void> {
    const cursor = (await this.options.cursor.read()) ?? parentNumber;
    const start = await this.startNear(parentNumber, cursor);
    if (start < parentNumber) {
      this.gap = { after: this.gap?.after ?? start, through: parentNumber };
    }
    await this.fillGap();
    await this.moveTo(number);
  }

  private async fillGap(): Promise<void> {
    if (this.gap === undefined) return;
    const { after, through } = this.gap;
    const reached = await this.queueBetween(after, through);
    this.gap = reached < through ? { after: reached, through } : undefined;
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
  private async startNear(tip: bigint, cursor: bigint): Promise<bigint> {
    const behind = tip - cursor;
    if (behind >= -MAX_BLOCKS_BEHIND && behind <= MAX_BLOCKS_BEHIND) {
      return behind < 0n ? tip : cursor;
    }
    if (behind < 0n) await this.options.queue.clear();
    const start = lower(tip, MAX_BLOCKS_BEHIND);
    this.options.logger.warn('monitor_jumped', {
      from: cursor.toString(10),
      to: start.toString(10),
    });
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
    if (previous === undefined || height > previous) this.advancedAt = Date.now();
  }
}

function lower(height: bigint, distance: bigint): bigint {
  return height > distance ? height - distance : 0n;
}
