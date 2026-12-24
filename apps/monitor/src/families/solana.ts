import { setTimeout as sleep } from 'node:timers/promises';
import type { ProviderEntry, RpcMethodClass, RpcProviderPool } from '@app/chain';
import { createLogger, type StructuredLogger } from '@app/domain';
import { decodeSolanaPubkeyRaw } from '@zkpay/family-solana';
import type { RegistryClient } from '@zkpay/registry';
import { LruCache } from '../bloom.js';
import {
  IncompleteBlockError,
  UnreadBlockError,
  buildSolanaDeferredSource,
  buildSolanaDeltaSource,
  type BlockHeader,
  type BlockRef,
  type CandidateTransfer,
  type FamilyAdapter,
  type ScannedBlock,
  type SweepFact,
  type WatchSet,
} from './adapter.js';
import {
  isPaymentAccount,
  type SolanaHolding,
  type SolanaToken,
} from './solana-payment-account.js';
import { readSolanaSweeps, type SolanaSweep } from './solana-sweeps.js';
import {
  hasSameBalances,
  toSolanaTransaction,
  type RpcSolanaBalances,
  type RpcSolanaTokenBalance,
  type RpcSolanaTransaction,
} from './solana-transaction.js';

const WS_SILENCE_TIMEOUT_MS = 45_000;
/**
 * A node can stream a block before its `getTransaction` knows the transactions in it. Waiting is
 * cheaper than a new connection, and what was read of the block is kept.
 */
const STREAMED_BLOCK_ATTEMPTS = 6;
const STREAMED_BLOCK_RETRY_MS = 400;
/** Caps in-flight buffered Solana WS block payloads (~2-3 MB each) to keep RAM strictly bounded during gap catch-up. */
const MAX_PENDING_WS_BLOCKS = 4;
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
const WARNED_ACCOUNTS_SIZE = 10_000;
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

/** The parts of a transaction every record made from it shares. */
interface TransactionContext {
  readonly txHash: string;
  readonly feePayer: string;
  readonly header: BlockHeader;
}

interface StreamedBlock {
  readonly slot: bigint;
  readonly block: SolanaBlockResponse;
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
  readonly context: TransactionContext;
  readonly keys: readonly string[];
  readonly meta: NonNullable<SolanaBlockTransaction['meta']>;
}

interface AccountCredit {
  readonly owner: string;
  readonly account: string;
  /** `null` for SOL. */
  readonly tokenBalance: RpcSolanaTokenBalance | null;
  readonly amount: bigint;
}

function hasEarlierParent(
  slot: bigint,
  { parentSlot }: Pick<SolanaBlockResponse, 'parentSlot'>,
): boolean {
  return BigInt(parentSlot) < slot;
}

/** Refuses a balance without its token program: the associated account cannot be told without it. */
function toToken({ mint, programId }: RpcSolanaTokenBalance): SolanaToken {
  if (programId === undefined) {
    throw new Error(`Solana balance of mint ${mint} does not name its token program`);
  }
  return { mint, program: programId };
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

function sweptOutOf(account: string, sweeps: readonly SolanaSweep[]): bigint {
  return sweeps.reduce(
    (total, sweep) =>
      sweep.kind === 'swept' && sweep.account === account
        ? total + sweep.merchantAmount + sweep.feeAmount
        : total,
    0n,
  );
}

function deriveWsUrl(provider: ProviderEntry): string | null {
  if (typeof provider.wsUrl === 'string' && /^wss?:\/\//i.test(provider.wsUrl)) {
    return provider.wsUrl;
  }
  const explicit = (provider.capabilities as Record<string, unknown>)['wsUrl'];
  if (typeof explicit === 'string' && /^wss?:\/\//i.test(explicit)) {
    return explicit;
  }
  if (/^wss?:\/\//i.test(provider.url)) {
    return provider.url;
  }
  if (/^https:\/\//i.test(provider.url)) {
    return `wss://${provider.url.slice('https://'.length)}`;
  }
  if (/^http:\/\//i.test(provider.url)) {
    return `ws://${provider.url.slice('http://'.length)}`;
  }
  return null;
}

function isBlockSubscribeUnsupported(err: { readonly code?: number; readonly message?: string } | undefined): boolean {
  if (err === undefined) return false;
  if (err.code === -32601) return true;
  const msg = err.message ?? '';
  return /method not found|not allowed|not supported|unsupported|disabled/i.test(msg);
}

type Commitment = 'finalized' | 'confirmed';

interface ReadOptions {
  readonly commitment: Commitment;
  readonly methodClass: RpcMethodClass;
}

/** Proofs have their own circuit breaker, so a node that cannot give one still serves new blocks. */
const PROOF_READ: ReadOptions = { commitment: 'finalized', methodClass: 'finality' };

export interface SolanaMonitorAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  /** Commitment used by the O(1) block follower (`'confirmed'` default -> <1s detection & WS streaming; finality promoted via `finalHead()`). */
  readonly commitment?: Commitment;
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
 * - A block that cannot be read in full is an error, never an empty block.
 */
export class SolanaMonitorAdapter implements FamilyAdapter {
  readonly family = 'solana';
  readonly network: string;
  readonly mode = 'block_follower' as const;
  readonly sparseBlockHeights = true;
  readonly streamIsFinalized: boolean;
  readonly finalBlockHash: FamilyAdapter['finalBlockHash'];

  private readonly pool: RpcProviderPool;
  private readonly nativeAssetId: string;
  private readonly commitment: Commitment;
  private readonly liveRead: ReadOptions;
  private readonly fetchConcurrency: number;
  private readonly programIds: ReadonlySet<string>;
  /** Keeps what was read of a block when the rest of it has to be read again. */
  private readonly sweepCache = new LruCache<string, readonly SolanaSweep[]>(SWEEP_CACHE_SIZE);
  private readonly warnedAccounts = new LruCache<string, true>(WARNED_ACCOUNTS_SIZE);
  private readonly logger: StructuredLogger;

  constructor(options: SolanaMonitorAdapterOptions) {
    this.network = options.network;
    this.pool = options.pool;
    this.nativeAssetId = `${options.network}/slip44:501`;
    this.commitment = options.commitment ?? 'confirmed';
    this.liveRead = { commitment: this.commitment, methodClass: 'block' };
    this.streamIsFinalized = this.commitment === 'finalized';
    this.finalBlockHash =
      this.commitment === 'finalized' ? null : (slot) => this.readFinalBlockHash(slot);
    this.fetchConcurrency = Math.max(1, options.fetchConcurrency ?? 6);
    this.logger = options.logger ?? createLogger('monitor');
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
    return this.readSlot({ commitment: this.commitment, methodClass: 'head' }, expected);
  }

  async finalHead(knownTip?: BlockRef, expected = 0n): Promise<BlockRef> {
    if (this.commitment === 'finalized' && knownTip !== undefined) {
      return knownTip;
    }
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

    const listed = await this.listBlocks(Number(fromHeight), Number(toHeight), this.liveRead);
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
    { commitment, methodClass } = this.liveRead,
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
      const [feePayer] = keys;
      if (tx.meta === null || txHash === undefined || feePayer === undefined) {
        throw new Error(`Solana block ${String(slot)} has an incomplete transaction`);
      }
      if (tx.meta.err !== null) continue;

      const successful = { context: { txHash, feePayer, header }, keys, meta: tx.meta };
      transactions.push(successful);
      if (await this.mayHoldWatchedSweep(keys, watch)) mentions.push(successful);
    }

    const { sweepsByTx, failure, hasMoreToRead } = await this.readSweeps(mentions, budget);
    const mentioned = new Set(mentions);
    const candidates: CandidateTransfer[] = [];
    const sweepFacts: SweepFact[] = [];
    for (const transaction of transactions) {
      const { context, keys, meta } = transaction;
      const sweeps = mentioned.has(transaction) ? sweepsByTx.get(context.txHash) : [];
      if (sweeps === undefined) continue;
      candidates.push(...(await this.readCredits(context, keys, meta, sweeps, watch)));
      sweepFacts.push(...(await this.toSweepFacts(context, sweeps, watch)));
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
      commitment: this.commitment,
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
        { commitment: this.commitment, encoding: 'json', maxSupportedTransactionVersion: 1 },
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

  /** A deposit gained what its balance grew by plus what the transaction swept out of it. */
  private async readCredits(
    { txHash, feePayer, header }: TransactionContext,
    keys: readonly string[],
    meta: NonNullable<SolanaBlockTransaction['meta']>,
    sweeps: readonly SolanaSweep[],
    watch: WatchSet,
  ): Promise<CandidateTransfer[]> {
    const candidates: CandidateTransfer[] = [];
    for (const credit of this.listCredits(keys, meta, sweeps)) {
      if (!watch.mayContain(credit.owner)) continue;
      const watched = await watch.resolve(credit.owner);
      if (watched?.deposit !== credit.owner) continue;

      const { account, amount, tokenBalance } = credit;
      const token = tokenBalance === null ? null : toToken(tokenBalance);
      const holding = { deposit: watched.deposit, account, token };
      if (!isPaymentAccount(holding)) {
        this.warnOnce(holding, txHash);
        continue;
      }

      candidates.push({
        network: this.network,
        txHash,
        source: buildSolanaDeltaSource(account),
        blockNumber: header.number,
        blockHash: header.hash,
        blockTime: header.time,
        deposit: watched.deposit,
        depositBytes: watched.depositBytes,
        from: `${this.network}:${feePayer}`,
        asset: this.assetId(token),
        amount,
        succeeded: true,
        internal: false,
        method: 'delta',
      });
    }
    return candidates;
  }

  private warnOnce({ deposit, account, token }: SolanaHolding, txHash: string): void {
    if (this.warnedAccounts.get(account) === true) return;
    this.warnedAccounts.set(account, true);
    this.logger.warn('monitor_other_token_account_paid', {
      network: this.network,
      deposit,
      mint: token?.mint,
      account,
      tx_hash: txHash,
    });
  }

  private *listCredits(
    keys: readonly string[],
    meta: NonNullable<SolanaBlockTransaction['meta']>,
    sweeps: readonly SolanaSweep[],
  ): Generator<AccountCredit> {
    for (const [i, account] of keys.entries()) {
      const amount =
        BigInt(meta.postBalances[i] ?? 0) -
        BigInt(meta.preBalances[i] ?? 0) +
        sweptOutOf(account, sweeps);
      if (amount > 0n) yield { owner: account, account, tokenBalance: null, amount };
    }

    const tokensBefore = new Map(
      (meta.preTokenBalances ?? []).map((b) => [b.accountIndex, BigInt(b.uiTokenAmount.amount)]),
    );
    for (const tokenBalance of meta.postTokenBalances ?? []) {
      const { accountIndex, owner, uiTokenAmount } = tokenBalance;
      const account = keys[accountIndex];
      if (owner === undefined || account === undefined) continue;
      const amount =
        BigInt(uiTokenAmount.amount) -
        (tokensBefore.get(accountIndex) ?? 0n) +
        sweptOutOf(account, sweeps);
      if (amount > 0n) yield { owner, account, tokenBalance, amount };
    }
  }

  private async toSweepFacts(
    { txHash, feePayer, header }: TransactionContext,
    sweeps: readonly SolanaSweep[],
    watch: WatchSet,
  ): Promise<SweepFact[]> {
    const facts: SweepFact[] = [];
    const seen = new Map<string, number>();
    for (const sweep of sweeps) {
      if ((await watch.resolve(sweep.deposit)) === undefined) continue;
      if (!isPaymentAccount(sweep)) continue;

      const { kind, deposit, token } = sweep;
      const ordinal = (seen.get(`${kind}:${deposit}`) ?? 0) + 1;
      seen.set(`${kind}:${deposit}`, ordinal);
      const common = {
        network: this.network,
        txHash,
        blockNumber: header.number,
        blockHash: header.hash,
        blockTime: header.time,
        deposit,
        depositBytes: decodeSolanaPubkeyRaw(deposit),
        asset: this.assetId(token),
        sweptBy: feePayer,
      };
      facts.push(
        kind === 'swept'
          ? {
              ...common,
              kind,
              source: buildSolanaDeltaSource(deposit, ordinal),
              merchantAmount: sweep.merchantAmount,
              feeAmount: sweep.feeAmount,
              feeTo: sweep.feeAmount > 0n ? 'treasury' : 'destination',
            }
          : {
              ...common,
              kind,
              source: buildSolanaDeferredSource(deposit, ordinal),
              merchantAmount: sweep.amountHeld,
              feeAmount: 0n,
            },
      );
    }
    return facts;
  }

  private assetId(token: SolanaToken | null): string {
    return token === null ? this.nativeAssetId : `${this.network}/token:${token.mint}`;
  }

  /**
   * Live push stream via Solana WebSocket `blockSubscribe(["all", { transactionDetails: "accounts" }])`
   * (0 HTTP RPC calls/sec at 10,000,000+ addresses!). Rotates across configured WS-capable providers
   * and automatically caches `-32601` unsupported endpoints so they are skipped on reconnect.
   */
  async subscribeCheckpoints(
    signal: AbortSignal,
    onFrame: (frame: ScannedBlock) => Promise<void>,
    watch: WatchSet,
  ): Promise<void> {
    const isAborted = (): boolean => signal.aborted;
    const errors: string[] = [];

    for (const provider of this.pool.providers) {
      if (isAborted()) return;
      if (!this.pool.isCapabilitySupported(provider.name, 'blockSubscribe')) continue;
      const wsUrl = deriveWsUrl(provider);
      if (wsUrl === null) continue;

      try {
        await this.subscribeViaWebSocket(provider, wsUrl, signal, onFrame, watch);
        return;
      } catch (err) {
        if (isAborted()) return;
        errors.push(`${provider.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (errors.length > 0) {
      throw new Error(`All Solana blockSubscribe WS providers failed: ${errors.join('; ')}`);
    }
    throw new Error(`No blockSubscribe-capable WS providers available for ${this.network}`);
  }

  private async readStreamedBlock(
    { slot, block }: StreamedBlock,
    watch: WatchSet,
    isClosed: () => boolean,
  ): Promise<ScannedBlock> {
    if (!hasEarlierParent(slot, block)) {
      throw new Error(
        `Solana block ${String(slot)} names slot ${String(block.parentSlot)} as its parent`,
      );
    }
    for (let attempt = 1; ; attempt += 1) {
      try {
        const budget = { remaining: MAX_SWEEP_READS_PER_WINDOW };
        return await this.processBlock(slot, block, watch, budget);
      } catch (err) {
        const canRetry = err instanceof IncompleteBlockError && attempt < STREAMED_BLOCK_ATTEMPTS;
        if (!canRetry || isClosed()) throw err;
        await sleep(STREAMED_BLOCK_RETRY_MS);
      }
    }
  }

  private subscribeViaWebSocket(
    provider: ProviderEntry,
    wsUrl: string,
    signal: AbortSignal,
    onFrame: (frame: ScannedBlock) => Promise<void>,
    watch: WatchSet,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        resolve();
        return;
      }

      const ws = new WebSocket(wsUrl, { headers: provider.headers ?? {} });
      let settled = false;
      let draining = false;
      const pending: StreamedBlock[] = [];
      let silenceTimer: ReturnType<typeof setTimeout> | undefined;

      const isClosedOrAborted = (): boolean => settled || signal.aborted;

      const drainQueue = async (): Promise<void> => {
        if (draining) return;
        draining = true;
        try {
          while (!isClosedOrAborted() && pending.length > 0) {
            const next = pending.shift();
            if (next === undefined) break;
            await watch.syncSinceLast?.();
            const scanned = await this.readStreamedBlock(next, watch, isClosedOrAborted);
            if (!isClosedOrAborted()) {
              await onFrame(scanned);
            }
          }
        } catch (err: unknown) {
          finish(err instanceof Error ? err : new Error(String(err)));
        } finally {
          draining = false;
        }
      };

      const clearTimers = (): void => {
        if (silenceTimer !== undefined) {
          clearTimeout(silenceTimer);
          silenceTimer = undefined;
        }
      };

      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        signal.removeEventListener('abort', onAbort);
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch {
          // Ignore close errors
        }
        if (err !== undefined) reject(err);
        else resolve();
      };

      const resetSilenceWatchdog = (): void => {
        clearTimers();
        silenceTimer = setTimeout(() => {
          finish(new Error(`Solana WS silent for ${String(WS_SILENCE_TIMEOUT_MS)}ms`));
        }, WS_SILENCE_TIMEOUT_MS);
        silenceTimer.unref();
      };

      const onAbort = (): void => {
        finish();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      resetSilenceWatchdog();

      ws.addEventListener('open', () => {
        if (settled || signal.aborted) return;
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'blockSubscribe',
            params: [
              'all',
              {
                commitment: this.commitment,
                encoding: 'json',
                transactionDetails: 'accounts',
                showRewards: false,
                maxSupportedTransactionVersion: 1,
              },
            ],
          }),
        );
      });

      ws.addEventListener('message', (event) => {
        if (settled || signal.aborted) return;
        const raw = typeof event.data === 'string' ? event.data : String(event.data);
        let msg: {
          readonly id?: number;
          readonly error?: { readonly code?: number; readonly message?: string };
          readonly method?: string;
          readonly params?: {
            readonly result?: {
              readonly value?: {
                readonly slot?: number;
                readonly block?: SolanaBlockResponse | null;
                readonly err?: unknown;
              };
            };
          };
        };
        try {
          msg = JSON.parse(raw) as typeof msg;
        } catch {
          return;
        }

        if (msg.id === 1 && msg.error !== undefined) {
          if (isBlockSubscribeUnsupported(msg.error)) {
            this.pool.markCapabilityUnsupported(provider.name, 'blockSubscribe');
          }
          finish(
            new Error(
              `blockSubscribe RPC ${String(msg.error.code ?? '')}: ${msg.error.message ?? 'rejected'}`,
            ),
          );
          return;
        }

        if (msg.method !== 'blockNotification') return;
        const val = msg.params?.result?.value;
        if (val?.slot === undefined || val.block === undefined || val.block === null) return;

        resetSilenceWatchdog();
        const slot = BigInt(val.slot);
        const block = val.block;

        if (pending.length >= MAX_PENDING_WS_BLOCKS) {
          pending.shift();
        }
        pending.push({ slot, block });
        void drainQueue();
      });

      ws.addEventListener('error', () => {
        if (!signal.aborted) {
          finish(new Error(`Solana WS connection error on ${provider.name}`));
        } else {
          finish();
        }
      });

      ws.addEventListener('close', () => {
        if (!settled) {
          if (signal.aborted) finish();
          else finish(new Error(`Solana WS closed on ${provider.name}`));
        }
      });
    });
  }
}
