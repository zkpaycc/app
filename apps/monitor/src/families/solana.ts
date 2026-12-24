import {
  AccountFilter,
  YellowstoneClient,
  type RpcMethodClass,
  type RpcProviderPool,
  type YellowstoneBlock,
} from '@app/chain';
import type { StructuredLogger } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import { LruCache } from '../bloom.js';
import {
  IncompleteBlockError,
  UnreadBlockError,
  type BlockHeader,
  type BlockRef,
  type BlockStream,
  type CandidateTransfer,
  type FamilyAdapter,
  type ScannedBlock,
  type SweepFact,
  type StreamedBlock,
  type WatchSet,
  type WatchedAddressFeed,
} from './adapter.js';
import {
  SolanaRecordReader,
  type SolanaBalanceChanges,
  type SolanaOwnedTokenBalance,
  type SolanaTransactionContext,
} from './solana-records.js';
import { readSolanaSweeps, type SolanaSweep } from './solana-sweeps.js';
import {
  hasSameBalances,
  toSolanaTransaction,
  type RpcSolanaBalances,
  type RpcSolanaTokenBalance,
  type RpcSolanaTransaction,
} from './solana-transaction.js';

/** Caps the blocks one `fetchWindow` call reads, however wide the window is. */
const MAX_BLOCKS_PER_WINDOW = 100;
/**
 * Caps the `getTransaction` calls one `fetchWindow` makes. Anybody can force such a call by naming
 * the sweep program and a deposit in a transaction, so a full block of them is read in several passes.
 */
const MAX_SWEEP_READS_PER_WINDOW = 500;
/** From this many on, one large request for the whole block is cheaper than one per transaction. */
const MIN_SWEEP_READS_FOR_FULL_BLOCK = 13;
const SWEEP_CACHE_SIZE = 50_000;
/** How far above a skipped slot to look for the next block. */
const SKIPPED_SLOT_LOOKAHEAD = 100;

/** A transaction in `getBlock` with `transactionDetails: 'accounts'`; its keys include loaded addresses. */
interface SolanaBlockTransaction {
  readonly transaction: {
    readonly signatures: readonly string[];
    readonly accountKeys: readonly { readonly pubkey: string }[];
  };
  readonly meta: RpcSolanaBalances | null;
}

export interface SolanaBlockResponse {
  readonly blockhash: string;
  readonly previousBlockhash: string;
  readonly parentSlot: number;
  readonly blockTime?: number | null;
  readonly transactions?: readonly SolanaBlockTransaction[];
}

/** `getBlock` with `transactionDetails: 'full'`. */
interface SolanaFullBlockResponse extends Omit<SolanaBlockResponse, 'transactions'> {
  readonly transactions?: readonly RpcSolanaTransaction[];
}

interface SolanaTransactionResponse extends RpcSolanaTransaction {
  readonly slot: number;
}

interface SweepReadBudget {
  remaining: number;
}

interface SweepReads {
  readonly sweepsByTx: ReadonlyMap<string, readonly SolanaSweep[]>;
  /** Why the transactions missing from `sweepsByTx` were not read. */
  readonly failure: Error | null;
  readonly hasMoreToRead: boolean;
}

interface SuccessfulTransaction {
  readonly context: SolanaTransactionContext;
  readonly changes: SolanaBalanceChanges;
  readonly meta: NonNullable<SolanaBlockTransaction['meta']>;
}

function hasEarlierParent(
  slot: bigint,
  { parentSlot }: Pick<SolanaBlockResponse, 'parentSlot'>,
): boolean {
  return BigInt(parentSlot) < slot;
}

function toBalanceChanges(
  accountKeys: readonly string[],
  meta: NonNullable<SolanaBlockTransaction['meta']>,
): SolanaBalanceChanges {
  return {
    accountKeys,
    preBalances: meta.preBalances.map(BigInt),
    postBalances: meta.postBalances.map(BigInt),
    preTokenBalances: (meta.preTokenBalances ?? []).map(toOwnedTokenBalance),
    postTokenBalances: (meta.postTokenBalances ?? []).map(toOwnedTokenBalance),
  };
}

function toOwnedTokenBalance(balance: RpcSolanaTokenBalance): SolanaOwnedTokenBalance {
  const { accountIndex, mint, owner, programId, uiTokenAmount } = balance;
  return { accountIndex, mint, owner, program: programId, amount: BigInt(uiTokenAmount.amount) };
}

function toHeader(slot: bigint, blk: SolanaBlockResponse): BlockHeader {
  return {
    number: slot,
    hash: blk.blockhash,
    parentHash: blk.previousBlockhash,
    parentNumber: BigInt(blk.parentSlot),
    time: new Date((blk.blockTime ?? Math.floor(Date.now() / 1000)) * 1000),
  };
}

function sweepCacheKey({ context }: SuccessfulTransaction): string {
  return `${context.header.hash}:${context.txHash}`;
}

type Commitment = 'finalized' | 'confirmed';

interface ReadOptions {
  readonly commitment: Commitment;
  readonly methodClass: RpcMethodClass;
}

const LIVE_READ: ReadOptions = { commitment: 'confirmed', methodClass: 'block' };
/** Proofs have their own circuit breaker, so a node that cannot give one still serves new blocks. */
const PROOF_READ: ReadOptions = { commitment: 'finalized', methodClass: 'finality' };

export interface SolanaMonitorAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  /**
   * Concurrent `getBlock` fetches during gap catch-up, and `getTransaction` fetches per block
   * (default `6`, >2x faster than Solana slot rate).
   */
  readonly fetchConcurrency?: number;
  readonly logger?: StructuredLogger;
}

/**
 * Solana block follower. Its RPC cost does not depend on how many deposits
 * are watched:
 * - Blocks are read without instructions (`transactionDetails: 'accounts'`). A credit is what a
 *   watched deposit, or its associated token account, gained in a transaction. Other token accounts
 *   of a deposit count for nothing (`isPaymentAccount`).
 * - Only a transaction that lists both the sweep program and a watched deposit is read in full, and
 *   sweeps are read from its instructions. A block with many of them is fetched once with all
 *   details, others take one `getTransaction` each. Results are kept, so reading a block again
 *   fetches only what failed before.
 * - New blocks arrive over a filtered gRPC stream, which carries every header and only the
 *   transactions that touch a watched deposit, a token account it owns or the sweep program.
 * - A block that cannot be read in full is an error, never an empty block.
 */
export class SolanaMonitorAdapter implements FamilyAdapter {
  readonly family = 'solana';
  readonly network: string;
  readonly mode = 'block_follower' as const;
  readonly sparseBlockHeights = true;
  readonly streamIsFinalized = false;
  readonly finalBlockHash = (slot: bigint): Promise<string | null> => this.readFinalBlockHash(slot);

  private readonly pool: RpcProviderPool;
  private readonly records: SolanaRecordReader;
  private readonly yellowstone: YellowstoneClient;
  private accounts: Promise<AccountFilter> | undefined;
  private stopFollowingAccounts: (() => void) | undefined;
  private readonly fetchConcurrency: number;
  private readonly programIds: ReadonlySet<string>;
  /** Keeps what was read of a block when the rest of it has to be read again. */
  private readonly sweepCache = new LruCache<string, readonly SolanaSweep[]>(SWEEP_CACHE_SIZE);

  constructor(options: SolanaMonitorAdapterOptions) {
    this.network = options.network;
    this.pool = options.pool;
    this.records = new SolanaRecordReader(options.network, options.logger);
    this.yellowstone = new YellowstoneClient(options.pool);
    this.fetchConcurrency = Math.max(1, options.fetchConcurrency ?? 6);
    this.programIds = new Set(
      options.registry
        .getSnapshot()
        .schemeDeployments.filter(
          ({ caip2, scheme, anchor }) =>
            caip2 === options.network &&
            scheme.startsWith('solana/') &&
            anchor.length > 0 &&
            !anchor.startsWith('TBD-'),
        )
        .map(({ anchor }) => anchor),
    );
  }

  tip(expected = 0n): Promise<BlockRef> {
    return this.readSlot({ commitment: 'confirmed', methodClass: 'head' }, expected);
  }

  finalHead(_knownTip?: BlockRef, expected = 0n): Promise<BlockRef> {
    return this.readSlot(PROOF_READ, expected);
  }

  private async readSlot(
    { commitment, methodClass }: ReadOptions,
    expected: bigint,
  ): Promise<BlockRef> {
    const { value: slot } = await this.pool.jsonRpc<number>('getSlot', [{ commitment }], {
      methodClass,
      isInconclusive: (answer) => typeof answer === 'number' && answer < expected,
    });
    return { number: BigInt(slot), hash: '' };
  }

  async block(ref: bigint | BlockRef): Promise<BlockHeader> {
    const slot = typeof ref === 'bigint' ? ref : ref.number;
    return toHeader(slot, await this.getBlock(slot, 'none'));
  }

  private async readFinalBlockHash(slot: bigint): Promise<string | null> {
    try {
      return (await this.getBlock(slot, 'none', PROOF_READ)).blockhash;
    } catch (err) {
      return this.readFinalHashFromNextBlock(slot, err);
    }
  }

  /** A node answers alike for a skipped slot and for a block it lacks; the next block's parent tells. */
  private async readFinalHashFromNextBlock(slot: bigint, unread: unknown): Promise<string | null> {
    const from = Number(slot) + 1;
    const [next] = await this.listBlocks(from, from + SKIPPED_SLOT_LOOKAHEAD, PROOF_READ);
    if (next === undefined) throw unread;
    const { parentSlot, previousBlockhash } = await this.getBlock(
      BigInt(next),
      'none',
      PROOF_READ,
    );
    if (parentSlot > Number(slot)) throw unread;
    return parentSlot === Number(slot) ? previousBlockhash : null;
  }

  /** An empty list can come from a node that lags, so it only counts when no other node knows more. */
  private async listBlocks(
    from: number,
    to: number,
    { commitment, methodClass }: ReadOptions,
  ): Promise<readonly number[]> {
    const { value } = await this.pool.jsonRpc<readonly number[]>(
      'getBlocks',
      [from, to, { commitment }],
      { methodClass, isInconclusive: (slots) => Array.isArray(slots) && slots.length === 0 },
      (v) => Array.isArray(v),
    );
    return value;
  }

  /**
   * Reads the blocks of `[fromHeight..toHeight]` in slot order. Slots without a block are absent
   * from the result, which ends early at a block that could not be read. When that is the first
   * block it throws `UnreadBlockError`.
   */
  async fetchWindow(
    fromHeight: bigint,
    toHeight: bigint,
    watch: WatchSet,
  ): Promise<readonly ScannedBlock[]> {
    if (toHeight < fromHeight) return [];

    const listed = await this.listBlocks(Number(fromHeight), Number(toHeight), LIVE_READ);
    const budget: SweepReadBudget = { remaining: MAX_SWEEP_READS_PER_WINDOW };
    const frames: ScannedBlock[] = [];
    const slots = listed.slice(0, MAX_BLOCKS_PER_WINDOW).map(BigInt);
    for (let i = 0; i < slots.length; i += this.fetchConcurrency) {
      const batch = slots.slice(i, i + this.fetchConcurrency);
      const results = await this.readBatch(batch, watch, budget);

      for (const [j, result] of results.entries()) {
        const next = frames.at(-1)?.header.number;
        const expectedFrom = next === undefined ? fromHeight : next + 1n;
        try {
          if (result.status === 'rejected') throw result.reason;
          const parents = await this.readUnlistedParents(
            result.value,
            expectedFrom,
            watch,
            budget,
          );
          frames.push(...parents, result.value);
        } catch (cause) {
          if (frames.length > 0) return frames;
          if (cause instanceof UnreadBlockError) throw cause;
          const laterBlockRead = results
            .slice(j + 1)
            .some((later) => later.status === 'fulfilled' || later.reason instanceof IncompleteBlockError);
          throw new UnreadBlockError(batch[j] ?? fromHeight, laterBlockRead, cause);
        }
      }
    }
    return frames;
  }

  /** Fetches the blocks at once, but spends the budget in slot order so the first one gets done. */
  private async readBatch(
    slots: readonly bigint[],
    watch: WatchSet,
    budget: SweepReadBudget,
  ): Promise<PromiseSettledResult<ScannedBlock>[]> {
    const blocks = slots.map((slot) => this.fetchBlock(slot, watch));
    await Promise.allSettled(blocks);
    const results: PromiseSettledResult<ScannedBlock>[] = [];
    for (const [i, slot] of slots.entries()) {
      const read = async (): Promise<ScannedBlock> =>
        this.processBlock(slot, (await blocks[i]) as SolanaBlockResponse, watch, budget);
      results.push(...(await Promise.allSettled([read()])));
    }
    return results;
  }

  /**
   * A node that lags behind the others leaves blocks out of `getBlocks`. The parent slot of the
   * next block gives them away, so they are read here instead of being taken for skipped slots.
   */
  private async readUnlistedParents(
    frame: ScannedBlock,
    fromHeight: bigint,
    watch: WatchSet,
    budget: SweepReadBudget,
  ): Promise<ScannedBlock[]> {
    const parents: ScannedBlock[] = [];
    let parentSlot = frame.header.parentNumber;
    while (parentSlot !== undefined && parentSlot >= fromHeight) {
      const slot = parentSlot;
      const parent = await this.readBlock(slot, watch, budget).catch((cause: unknown) => {
        throw new UnreadBlockError(slot, true, cause);
      });
      parents.unshift(parent);
      parentSlot = parent.header.parentNumber;
    }
    return parents;
  }

  private async readBlock(
    slot: bigint,
    watch: WatchSet,
    budget: SweepReadBudget,
  ): Promise<ScannedBlock> {
    return this.processBlock(slot, await this.fetchBlock(slot, watch), watch, budget);
  }

  private fetchBlock(slot: bigint, watch: WatchSet): Promise<SolanaBlockResponse> {
    return this.getBlock(slot, watch.isEmpty() ? 'none' : 'accounts');
  }

  private async getBlock<T extends Omit<SolanaBlockResponse, 'transactions'> = SolanaBlockResponse>(
    slot: bigint,
    transactionDetails: 'none' | 'accounts' | 'full',
    { commitment, methodClass } = LIVE_READ,
  ): Promise<T> {
    const { value } = await this.pool.jsonRpc<T>(
      'getBlock',
      [
        Number(slot),
        {
          commitment,
          encoding: 'json',
          transactionDetails,
          rewards: false,
          maxSupportedTransactionVersion: 1,
        },
      ],
      { methodClass },
      (blk: T | null) =>
        typeof blk?.blockhash === 'string' &&
        typeof blk.parentSlot === 'number' &&
        hasEarlierParent(slot, blk),
    );
    return value;
  }

  private async processBlock(
    slot: bigint,
    blk: SolanaBlockResponse,
    watch: WatchSet,
    budget: SweepReadBudget,
  ): Promise<ScannedBlock> {
    const header = toHeader(slot, blk);
    if (watch.isEmpty()) return { header, candidates: [], sweepFacts: [] };
    if (blk.transactions === undefined) {
      throw new Error(`Solana block ${String(slot)} came without transactions`);
    }

    const transactions: SuccessfulTransaction[] = [];
    const mentions: SuccessfulTransaction[] = [];
    for (const tx of blk.transactions) {
      const keys = tx.transaction.accountKeys.map(({ pubkey }) => pubkey);
      const [txHash] = tx.transaction.signatures;
      if (tx.meta === null || txHash === undefined || keys.length === 0) {
        throw new Error(`Solana block ${String(slot)} has an incomplete transaction`);
      }
      if (tx.meta.err !== null) continue;

      const successful = {
        context: { txHash, header },
        changes: toBalanceChanges(keys, tx.meta),
        meta: tx.meta,
      };
      transactions.push(successful);
      if (await this.mayHoldWatchedSweep(keys, watch)) mentions.push(successful);
    }

    const { sweepsByTx, failure, hasMoreToRead } = await this.readSweeps(mentions, budget);
    const mentioned = new Set(mentions);
    const candidates: CandidateTransfer[] = [];
    const sweepFacts: SweepFact[] = [];
    for (const transaction of transactions) {
      const { context, changes } = transaction;
      const sweeps = mentioned.has(transaction) ? sweepsByTx.get(context.txHash) : [];
      if (sweeps === undefined) continue;
      const records = await this.records.read(context, changes, sweeps, watch);
      candidates.push(...records.candidates);
      sweepFacts.push(...records.sweepFacts);
    }
    const frame = { header, candidates, sweepFacts };
    if (failure !== null) throw new IncompleteBlockError(frame, hasMoreToRead, failure);
    return frame;
  }

  private async mayHoldWatchedSweep(keys: readonly string[], watch: WatchSet): Promise<boolean> {
    if (!keys.some((key) => this.programIds.has(key))) return false;
    for (const key of keys) {
      if (watch.mayContain(key) && (await watch.resolve(key)) !== undefined) return true;
    }
    return false;
  }

  /** Reads on past a failure, so that the next attempt only has to fetch what is still missing. */
  private async readSweeps(
    transactions: readonly SuccessfulTransaction[],
    budget: SweepReadBudget,
  ): Promise<SweepReads> {
    const sweepsByTx = new Map<string, readonly SolanaSweep[]>();
    let missing: SuccessfulTransaction[] = [];
    for (const transaction of transactions) {
      const known = this.sweepCache.get(sweepCacheKey(transaction));
      if (known === undefined) missing.push(transaction);
      else sweepsByTx.set(transaction.context.txHash, known);
    }

    if (missing.length >= MIN_SWEEP_READS_FOR_FULL_BLOCK) {
      missing = await this.readSweepsFromFullBlock(missing, sweepsByTx);
    }

    const affordable = missing.slice(0, budget.remaining);
    budget.remaining -= affordable.length;
    const leftOver = missing.length - affordable.length;
    let failure = leftOver > 0 ? new Error(`${String(leftOver)} transactions left for later`) : null;
    let fetched = 0;

    for (let i = 0; i < affordable.length; i += this.fetchConcurrency) {
      const batch = affordable.slice(i, i + this.fetchConcurrency);
      await Promise.all(
        batch.map(async (transaction) => {
          try {
            const sweeps = await this.fetchSweeps(transaction);
            this.keepSweeps(transaction, sweeps, sweepsByTx);
            fetched += 1;
          } catch (err) {
            failure = err instanceof Error ? err : new Error(String(err));
          }
        }),
      );
    }
    return { sweepsByTx, failure, hasMoreToRead: leftOver > 0 && fetched > 0 };
  }

  private keepSweeps(
    transaction: SuccessfulTransaction,
    sweeps: readonly SolanaSweep[],
    sweepsByTx: Map<string, readonly SolanaSweep[]>,
  ): void {
    sweepsByTx.set(transaction.context.txHash, sweeps);
    this.sweepCache.set(sweepCacheKey(transaction), sweeps);
  }

  /** Returns the transactions it could not read, all of them when no node serves the full block. */
  private async readSweepsFromFullBlock(
    missing: readonly SuccessfulTransaction[],
    sweepsByTx: Map<string, readonly SolanaSweep[]>,
  ): Promise<SuccessfulTransaction[]> {
    const [first] = missing;
    if (first === undefined) return [];
    const { header } = first.context;
    const block = await this.getBlock<SolanaFullBlockResponse>(header.number, 'full', {
      commitment: 'confirmed',
      methodClass: 'fullBlock',
    }).catch(() => null);
    if (block?.blockhash !== header.hash) return [...missing];

    const byHash = new Map(block.transactions?.map((tx) => [tx.transaction.signatures[0], tx]));
    return missing.filter((transaction) => {
      const tx = byHash.get(transaction.context.txHash);
      if (tx === undefined) return true;
      try {
        const sweeps = readSolanaSweeps(toSolanaTransaction(tx), this.programIds);
        this.keepSweeps(transaction, sweeps, sweepsByTx);
        return false;
      } catch {
        return true;
      }
    });
  }

  /** Refuses an answer about another execution of the transaction, as a node on another fork gives. */
  private async fetchSweeps({ context, meta }: SuccessfulTransaction): Promise<SolanaSweep[]> {
    const { value: tx } = await this.pool.jsonRpc<SolanaTransactionResponse | null>(
      'getTransaction',
      [
        context.txHash,
        { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 1 },
      ],
      { methodClass: 'transaction', isInconclusive: (result) => result === null },
      (result) =>
        result !== null &&
        BigInt(result.slot) === context.header.number &&
        result.meta !== null &&
        hasSameBalances(result.meta, meta),
    );
    if (tx === null) throw new Error(`No node has Solana transaction ${context.txHash} yet`);
    return readSolanaSweeps(toSolanaTransaction(tx), this.programIds);
  }

  async streamBlocks({ signal, watch, resumeAfter, onBlock }: BlockStream): Promise<void> {
    this.accounts ??= this.followWatchedAccounts(watch);
    await this.yellowstone.subscribe({
      signal,
      accounts: await this.accounts,
      resumeAfter,
      refreshAccounts: async () => watch.syncSinceLast?.(),
      onBlock: async (block) => {
        await onBlock(await this.scanStreamedBlock(block, watch));
      },
    });
  }

  close(): void {
    this.stopFollowingAccounts?.();
    this.accounts = undefined;
    this.yellowstone.close();
  }

  private async followWatchedAccounts(feed: WatchedAddressFeed): Promise<AccountFilter> {
    const accounts = new AccountFilter();
    for (const programId of this.programIds) accounts.add(programId);

    this.stopFollowingAccounts = feed.onAddressAdded((address) => {
      accounts.add(address);
    });
    try {
      for await (const page of feed.addressPages()) {
        for (const address of page) accounts.add(address);
      }
    } catch (err) {
      this.stopFollowingAccounts();
      this.accounts = undefined;
      throw err;
    }
    return accounts;
  }

  private async scanStreamedBlock(
    block: YellowstoneBlock,
    watch: WatchSet,
  ): Promise<StreamedBlock> {
    const header: BlockHeader = {
      number: block.slot,
      hash: block.blockhash,
      parentHash: block.parentBlockhash,
      parentNumber: block.parentSlot,
      time: block.time ?? new Date(),
    };
    const candidates: CandidateTransfer[] = [];
    const sweepFacts: SweepFact[] = [];
    for (const tx of block.transactions) {
      if (tx.failed) continue;
      const context = { txHash: tx.signature, header };
      const sweeps = readSolanaSweeps(tx, this.programIds);
      const records = await this.records.read(context, tx, sweeps, watch);
      candidates.push(...records.candidates);
      sweepFacts.push(...records.sweepFacts);
    }
    const scanned = { header, candidates, sweepFacts };
    return block.filterIsBehind ? { ...scanned, mayMissPayments: true } : scanned;
  }
}
