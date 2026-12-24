import type { StructuredLogger } from '@app/domain';
import type { BlockStore, Cursor } from './block-store.js';
import { mapConcurrently } from './concurrency.js';
import type {
  FamilyAdapter,
  PaymentLookup,
  ScannedBlock,
} from './families/adapter.js';
import { RereadQueue } from './reread-queue.js';

/** Further behind than this, the blocks in between are left out to be at the tip again. */
const MAX_BLOCKS_BEHIND = 1_000n;
const MAX_BLOCKS_PER_PASS = 30;
const CONCURRENT_READS = 6;
const CURSOR_SAVE_INTERVAL_MS = 10_000;
/** After this long without a new block the node may be stuck, so the others are asked too. */
const STALLED_AFTER_MS = 60_000;

export interface BlockFollowerOptions {
  readonly adapter: FamilyAdapter;
  readonly payments: PaymentLookup;
  readonly store: BlockStore;
  readonly logger: StructuredLogger;
  /** How many blocks a reorg can replace. */
  readonly reorgWindow: bigint;
  /** Where a network without a cursor starts. The tip when left out. */
  readonly firstBlock?: bigint;
}

interface ReadResult {
  readonly height: bigint;
  /** `null` when it could not be read or stored. */
  readonly block: ScannedBlock | null;
  /** Why the block has to be read again, if it has to. */
  readonly error?: unknown;
}

/** Blocks that were not listed, as by a node that lags behind. Only the highest is known. */
interface Gap {
  readonly highest: bigint;
  readonly lowest: bigint;
}

interface Progress {
  readonly cursor: Cursor;
  readonly gaps: readonly Gap[];
  /** The last block that is not built on the one read before it. */
  readonly forkedAt: bigint | null;
}

/**
 * Reads every new block once and stores what it finds. It always moves on: a block that cannot be
 * read or stored is tried a few more times on the side and then left out, payments included.
 */
export class BlockFollower {
  private readonly rereads = new RereadQueue();
  private cursor: Cursor | undefined;
  private cursorSavedAt = 0;
  private advancedAt = Date.now();

  constructor(private readonly options: BlockFollowerOptions) {}

  /** Reads up to the tip, then stays connected to the chain's stream if it has one. */
  async follow(signal: AbortSignal): Promise<void> {
    await this.readNewBlocks(signal);
    try {
      await this.options.adapter.streamBlocks?.({
        signal,
        payments: this.options.payments,
        resumeAfter: () => this.cursor?.number,
        onBlock: (block) => this.readUpTo(block.header.number, signal, block),
      });
    } catch (error) {
      if (!signal.aborted) this.options.logger.warn('monitor_stream_failed', { error });
    }
  }

  async readNewBlocks(signal: AbortSignal): Promise<void> {
    const known = (await this.openCursor())?.number ?? 0n;
    const isStalled = Date.now() - this.advancedAt > STALLED_AFTER_MS;
    const tip = await this.options.adapter.tip(isStalled ? known + 1n : known);
    await this.readUpTo(tip, signal);
  }

  /** Looks for transfers that a reorg moved away from `height`. */
  async rereadAround(height: bigint): Promise<void> {
    const cursor = await this.openCursor();
    if (cursor === undefined) return;
    const { reorgWindow } = this.options;
    const highest = height + reorgWindow < cursor.number ? height + reorgWindow : cursor.number;
    this.reread(await this.listHeights(this.windowBelow(height), highest));
  }

  private async openCursor(): Promise<Cursor | undefined> {
    this.cursor ??= await this.options.store.readCursor();
    return this.cursor;
  }

  private async readUpTo(
    target: bigint,
    signal: AbortSignal,
    streamed?: ScannedBlock,
  ): Promise<void> {
    let hasMore = true;
    while (hasMore && !signal.aborted) hasMore = await this.readPass(target, streamed);
  }

  /** Reads the next blocks and those due to be read again. Returns whether more can be read now. */
  private async readPass(target: bigint, streamed?: ScannedBlock): Promise<boolean> {
    const start = this.startNear(target, await this.openCursor());
    const heights = await this.listNewHeights(start.number + 1n, target, streamed);
    const batch = heights.slice(0, MAX_BLOCKS_PER_PASS);
    const rereads = this.rereads.due(Date.now(), MAX_BLOCKS_PER_PASS);

    const reread = await this.readAndStore(rereads);
    const read = await this.readAndStore(batch, streamed);
    const { cursor, gaps, forkedAt } = moveOver(start, read);
    const replaced = forkedAt === null ? [] : await this.listReplaced(forkedAt);
    await this.advance(cursor, [...reread, ...read]);
    this.reread(replaced);
    for (const { highest, lowest } of gaps) this.rereads.add(highest, Date.now(), lowest);
    return heights.length > batch.length || this.rereads.due(Date.now(), 1).length > 0;
  }

  private startNear(target: bigint, cursor: Cursor | undefined): Cursor {
    if (cursor === undefined) {
      return { number: (this.options.firstBlock ?? target) - 1n, hash: null };
    }
    const behind = target - cursor.number;
    const isPastTheChain = behind < 0n && cursor.hash === null;
    if (isPastTheChain) return { number: target - 1n, hash: null };
    if (behind <= MAX_BLOCKS_BEHIND && behind >= -MAX_BLOCKS_BEHIND) return cursor;
    const number = target > MAX_BLOCKS_BEHIND ? target - MAX_BLOCKS_BEHIND : 0n;
    this.options.logger.warn('monitor_jumped', {
      from: cursor.number.toString(10),
      to: number.toString(10),
    });
    return { number, hash: null };
  }

  private async listNewHeights(
    from: bigint,
    target: bigint,
    streamed: ScannedBlock | undefined,
  ): Promise<readonly bigint[]> {
    if (from > target) return [];
    if (streamed === undefined) return this.listHeights(from, target);
    const { parentNumber } = streamed.header;
    const skipped = parentNumber < from ? [] : await this.listHeights(from, parentNumber);
    return [...skipped, target];
  }

  private async listHeights(from: bigint, to: bigint): Promise<readonly bigint[]> {
    const { adapter } = this.options;
    if (adapter.listHeights !== undefined) return adapter.listHeights(from, to);
    return Array.from({ length: Number(to - from) + 1 }, (_, i) => from + BigInt(i));
  }

  private async readAndStore(
    heights: readonly bigint[],
    streamed?: ScannedBlock,
  ): Promise<ReadResult[]> {
    const reads = await mapConcurrently(heights, CONCURRENT_READS, (height) =>
      this.read(height, streamed),
    );
    const results: ReadResult[] = [];
    for (const read of reads) results.push(await this.store(read));
    return results;
  }

  private async read(height: bigint, streamed: ScannedBlock | undefined): Promise<ReadResult> {
    const isUsable = streamed?.header.number === height && streamed.mayMissPayments !== true;
    try {
      const { adapter, payments } = this.options;
      const block = isUsable ? streamed : await adapter.readBlock(height, payments);
      if (block.mayMissPayments !== true) return { height, block };
      return { height, block, error: new Error('Some payments of the block could not be read') };
    } catch (error) {
      return { height, block: null, error };
    }
  }

  private async store(read: ReadResult): Promise<ReadResult> {
    if (read.block === null) return read;
    try {
      await this.options.store.save(read.block);
      return read;
    } catch (error) {
      return { height: read.height, block: null, error };
    }
  }

  private async advance(cursor: Cursor, results: readonly ReadResult[]): Promise<void> {
    const now = Date.now();
    const failed = results.filter(({ error }) => error !== undefined);
    if (failed.length > 0 || now - this.cursorSavedAt > CURSOR_SAVE_INTERVAL_MS) {
      const waiting = [...this.rereads.heights(), ...failed.map(({ height }) => height)];
      // Throws while the database is down, so that is not held against the blocks.
      await this.options.store.saveCursor(below(waiting, cursor));
      this.cursorSavedAt = now;
    }
    if (cursor.number !== this.cursor?.number) this.advancedAt = now;
    this.cursor = cursor;

    for (const { height, block, error } of results) {
      if (error === undefined) this.finishReread(height, block);
      else if (!this.rereads.failed(height, now)) {
        this.options.logger.warn('monitor_block_skipped', { block: height.toString(10), error });
      }
    }
  }

  /** In a gap, each block names the next one to read. */
  private finishReread(height: bigint, block: ScannedBlock | null): void {
    const lowest = this.rereads.succeeded(height);
    const parent = block?.header.parentNumber;
    if (lowest !== undefined && parent !== undefined && parent >= lowest) {
      this.rereads.add(parent, Date.now(), lowest);
    }
  }

  private async listReplaced(forkedAt: bigint): Promise<readonly bigint[]> {
    this.options.logger.info('monitor_reorg', { block: forkedAt.toString(10) });
    return this.listHeights(this.windowBelow(forkedAt), forkedAt - 1n);
  }

  private windowBelow(height: bigint): bigint {
    const { reorgWindow } = this.options;
    return height > reorgWindow ? height - reorgWindow : 0n;
  }

  private reread(heights: readonly bigint[]): void {
    for (const height of heights) this.rereads.add(height, Date.now());
  }
}

/** Where a restart has to go on to read the waiting blocks as well. */
function below(waiting: readonly bigint[], cursor: Cursor): Cursor {
  return waiting.reduce<Cursor>(
    (lowest, height) => (height <= lowest.number ? { number: height - 1n, hash: null } : lowest),
    cursor,
  );
}

function moveOver(start: Cursor, results: readonly ReadResult[]): Progress {
  let cursor = start;
  let forkedAt: bigint | null = null;
  const gaps: Gap[] = [];
  for (const { height, block } of results) {
    if (block !== null) {
      const { parentNumber, parentHash } = block.header;
      const isLinked = parentNumber === cursor.number && parentHash === cursor.hash;
      if (parentNumber > cursor.number) {
        gaps.push({ highest: parentNumber, lowest: cursor.number + 1n });
      } else if (cursor.hash !== null && !isLinked) {
        forkedAt = height;
      }
    }
    cursor = { number: height, hash: block?.header.hash ?? null };
  }
  return { cursor, gaps, forkedAt };
}
