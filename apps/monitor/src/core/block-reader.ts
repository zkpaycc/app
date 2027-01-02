import type { StructuredLogger } from '@app/domain';
import type { BlockData, BlockHeader, BlockScanner } from './adapter.js';
import type { BlockProcessor, MatchedMoves } from './block-processor.js';
import type { BlockQueue } from './block-queue.js';
import type { BlockStore } from './block-store.js';
import type { KnownHeaders } from './known-headers.js';
import { MoveSet, listMoves } from './moves.js';
import type { TransactionCheck, UnprovenTransaction } from './transaction-check.js';

export interface BlockReaderOptions {
  readonly scanner: BlockScanner;
  readonly processor: BlockProcessor;
  readonly check: TransactionCheck;
  readonly blocks: BlockQueue;
  readonly store: BlockStore;
  readonly known: KnownHeaders;
  readonly logger: StructuredLogger;
}

export class BlockReader {
  private savedAt = performance.now();

  constructor(private readonly options: BlockReaderOptions) {}

  get lastSavedAt(): number {
    return this.savedAt;
  }

  async read(height: bigint): Promise<void> {
    const { scanner, known } = this.options;
    const readAt = new Date();
    const block = await scanner.readBlock(height, known.hashInNextBlock(height));
    await this.save(block, readAt);
  }

  /** Stores what another company shows too, and throws when that is not all, to be read again. */
  async save(block: BlockData, readAt: Date): Promise<void> {
    const { header, providerName } = block;
    const { processor, store, blocks, known, logger } = this.options;
    if (known.isReplaced(header)) {
      throw new Error('The block is not the one that the next block is built on');
    }
    known.remember(header);
    processor.reportFeeCollections(block);
    const matched = await store.leaveOutUnwanted(await processor.match(block));
    const unproven = await this.listUnproven(header, matched, providerName);
    await store.save({ header, ...leaveOut(matched, unproven) }, readAt);
    this.savedAt = performance.now();
    if (known.isParentReplaced(header)) {
      logger.info('monitor_reorg', { block: header.parentNumber.toString(10) });
      await blocks.add([{ number: header.parentNumber, hash: header.parentHash }]);
    }
    if (unproven.length > 0) throw new UnprovenError(header.number, unproven);
  }

  private async listUnproven(
    header: BlockHeader,
    matched: MatchedMoves,
    sender: string,
  ): Promise<readonly UnprovenTransaction[]> {
    const moves = listMoves(matched);
    if (moves.length === 0) return [];
    const txHashes = moves.map(({ txHash }) => txHash);
    const stored = new MoveSet(await this.options.store.storedMoves(header, txHashes));
    const unchecked = moves.filter((move) => !stored.has(move));
    return this.options.check.listUnproven(header, unchecked, sender);
  }
}

export class UnprovenError extends Error {
  override readonly name = 'UnprovenError';

  constructor(
    height: bigint,
    readonly transactions: readonly UnprovenTransaction[],
  ) {
    const txHashes = transactions.map(({ txHash }) => txHash).join(', ');
    super(`No other provider shows ${txHashes} in block ${height.toString(10)}`);
  }
}

function leaveOut(
  { candidates, sweepFacts }: MatchedMoves,
  unproven: readonly UnprovenTransaction[],
): MatchedMoves {
  const txHashes = new Set(unproven.map(({ txHash }) => txHash));
  const isLeft = ({ txHash }: { readonly txHash: string }): boolean => !txHashes.has(txHash);
  return { candidates: candidates.filter(isLeft), sweepFacts: sweepFacts.filter(isLeft) };
}
