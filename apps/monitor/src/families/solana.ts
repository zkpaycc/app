import {
  AccountFilter,
  YellowstoneClient,
  type RpcMethodClass,
  type RpcProviderPool,
  type YellowstoneBlock,
} from '@app/chain';
import { createLogger, type StructuredLogger } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type {
  BlockHeader,
  BlockStream,
  FamilyAdapter,
  PaymentLookup,
  ScannedBlock,
} from './adapter.js';
import {
  SolanaRecordReader,
  type SolanaBalanceChanges,
  type SolanaOwnedTokenBalance,
} from './solana-records.js';
import { readSolanaSweeps, type SolanaSweep } from './solana-sweeps.js';
import {
  toSolanaTransaction,
  type RpcSolanaBalances,
  type RpcSolanaTokenBalance,
  type RpcSolanaTransaction,
} from './solana-transaction.js';

/** How far above a skipped slot to look for the next block. */
const SKIPPED_SLOT_LOOKAHEAD = 100;
/** Covers payments whose transaction was still open at the last look, and clocks that differ. */
const ADDRESS_OVERLAP_MS = 60_000;

interface RpcBlock<Transaction = unknown> {
  readonly blockhash: string;
  readonly previousBlockhash: string;
  readonly parentSlot: number;
  readonly blockTime?: number | null;
  readonly transactions?: readonly Transaction[];
}

/** A transaction of a block read without instructions. Its keys include the loaded addresses. */
interface RpcAccountsTransaction {
  readonly transaction: {
    readonly signatures: readonly string[];
    readonly accountKeys: readonly { readonly pubkey: string }[];
  };
  readonly meta: RpcSolanaBalances | null;
}

interface ReadOptions {
  readonly commitment: 'finalized' | 'confirmed';
  readonly methodClass: RpcMethodClass;
}

const NO_SWEEPS: ReadonlyMap<string, readonly SolanaSweep[]> = new Map();

const LIVE_READ: ReadOptions = { commitment: 'confirmed', methodClass: 'block' };
/** Proofs have their own circuit breaker, so a node that cannot give one still serves new blocks. */
const PROOF_READ: ReadOptions = { commitment: 'finalized', methodClass: 'finality' };

export interface SolanaMonitorAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly logger?: StructuredLogger;
}

/**
 * New blocks arrive over a filtered gRPC stream, which carries every header and only the
 * transactions that touch a deposit, a token account it owns or the sweep program. Blocks the
 * stream left out are fetched. A payment is what a deposit or its associated token account gained in
 * a transaction, and a sweep is read from the instructions of our program.
 */
export class SolanaMonitorAdapter implements FamilyAdapter {
  readonly family = 'solana';
  readonly network: string;

  private readonly pool: RpcProviderPool;
  private readonly records: SolanaRecordReader;
  private readonly yellowstone: YellowstoneClient;
  private readonly programIds: ReadonlySet<string>;
  private readonly accounts = new AccountFilter();
  private accountsKnownUntil = new Date(0);

  constructor({ network, pool, registry, logger }: SolanaMonitorAdapterOptions) {
    this.network = network;
    this.pool = pool;
    this.records = new SolanaRecordReader(network, logger ?? createLogger('monitor'));
    this.yellowstone = new YellowstoneClient(pool);
    this.programIds = new Set(
      registry
        .getSnapshot()
        .schemeDeployments.filter(
          ({ caip2, scheme, anchor }) =>
            caip2 === network &&
            scheme.startsWith('solana/') &&
            anchor.length > 0 &&
            !anchor.startsWith('TBD-'),
        )
        .map(({ anchor }) => anchor),
    );
    for (const programId of this.programIds) this.accounts.add(programId);
  }

  tip(atLeast: bigint): Promise<bigint> {
    return this.readSlot({ commitment: 'confirmed', methodClass: 'head' }, atLeast);
  }

  finalHeight(atLeast: bigint): Promise<bigint> {
    return this.readSlot(PROOF_READ, atLeast);
  }

  async finalBlockHash(slot: bigint): Promise<string | null> {
    try {
      return (await this.getBlock(slot, 'none', PROOF_READ)).blockhash;
    } catch (err) {
      return this.readFinalHashFromNextBlock(slot, err);
    }
  }

  /** An empty list can come from a node that lags, so it only counts when no other node knows more. */
  async listHeights(from: bigint, to: bigint, options = LIVE_READ): Promise<readonly bigint[]> {
    const { commitment, methodClass } = options;
    const { value } = await this.pool.jsonRpc<readonly number[]>(
      'getBlocks',
      [Number(from), Number(to), { commitment }],
      { methodClass, isInconclusive: (slots) => Array.isArray(slots) && slots.length === 0 },
      (slots) => Array.isArray(slots),
    );
    return value.map(BigInt);
  }

  async readBlock(slot: bigint, payments: PaymentLookup): Promise<ScannedBlock> {
    const block = await this.getBlock<RpcAccountsTransaction>(slot, 'accounts');
    if (block.transactions === undefined) {
      throw new Error(`Solana block ${String(slot)} came without transactions`);
    }
    const transactions = block.transactions.map(({ transaction, meta }) => {
      const keys = transaction.accountKeys.map(({ pubkey }) => pubkey);
      const [txHash] = transaction.signatures;
      if (meta === null || txHash === undefined || keys.length === 0) {
        throw new Error(`Solana block ${String(slot)} has an incomplete transaction`);
      }
      return { txHash, hasFailed: meta.err !== null, changes: toBalanceChanges(keys, meta) };
    });
    const successful = transactions.filter(({ hasFailed }) => !hasFailed);

    const mayHoldSweeps = successful.some(({ changes }) =>
      changes.accountKeys.some((key) => this.programIds.has(key)),
    );
    const sweeps = mayHoldSweeps ? await this.readSweeps(slot, block.blockhash) : NO_SWEEPS;
    return this.records.read(
      toHeader(slot, block),
      successful.map(({ txHash, changes }) => ({
        txHash,
        changes,
        sweeps: sweeps.get(txHash) ?? [],
      })),
      payments,
    );
  }

  async streamBlocks({ signal, payments, resumeAfter, onBlock }: BlockStream): Promise<void> {
    await this.addNewAccounts(payments);
    await this.yellowstone.subscribe({
      signal,
      accounts: this.accounts,
      resumeAfter: () => Promise.resolve(resumeAfter()),
      refreshAccounts: () => this.addNewAccounts(payments),
      onBlock: async (block) => {
        await onBlock(await this.readStreamedBlock(block, payments));
      },
    });
  }

  close(): void {
    this.yellowstone.close();
  }

  private async addNewAccounts(payments: PaymentLookup): Promise<void> {
    const now = Date.now();
    for await (const page of payments.addressPages(this.accountsKnownUntil)) {
      for (const address of page) this.accounts.add(address);
    }
    this.accountsKnownUntil = new Date(now - ADDRESS_OVERLAP_MS);
  }

  private async readStreamedBlock(
    block: YellowstoneBlock,
    payments: PaymentLookup,
  ): Promise<ScannedBlock> {
    const header: BlockHeader = {
      number: block.slot,
      hash: block.blockhash,
      parentHash: block.parentBlockhash,
      parentNumber: block.parentSlot,
      time: block.time ?? new Date(),
    };
    const transactions = block.transactions
      .filter(({ failed }) => !failed)
      .map((tx) => ({
        txHash: tx.signature,
        changes: tx,
        sweeps: readSolanaSweeps(tx, this.programIds),
      }));
    const scanned = await this.records.read(header, transactions, payments);
    return block.filterIsBehind ? { ...scanned, mayMissPayments: true } : scanned;
  }

  /** Sweeps show only in the instructions, so the block is read once more with all its details. */
  private async readSweeps(
    slot: bigint,
    blockhash: string,
  ): Promise<ReadonlyMap<string, readonly SolanaSweep[]>> {
    const block = await this.getBlock<RpcSolanaTransaction>(slot, 'full', {
      commitment: 'confirmed',
      methodClass: 'fullBlock',
    });
    if (block.blockhash !== blockhash || block.transactions === undefined) {
      throw new Error(`Solana block ${String(slot)} could not be read with its instructions`);
    }
    return new Map(
      block.transactions
        .filter((tx) => this.mentionsProgram(tx))
        .map((tx) => [
          tx.transaction.signatures[0] ?? '',
          readSolanaSweeps(toSolanaTransaction(tx), this.programIds),
        ]),
    );
  }

  private mentionsProgram({ transaction, meta }: RpcSolanaTransaction): boolean {
    const keys = [
      ...transaction.message.accountKeys,
      ...(meta?.loadedAddresses?.writable ?? []),
      ...(meta?.loadedAddresses?.readonly ?? []),
    ];
    return keys.some((key) => this.programIds.has(key));
  }

  private async readSlot(
    { commitment, methodClass }: ReadOptions,
    atLeast: bigint,
  ): Promise<bigint> {
    const { value: slot } = await this.pool.jsonRpc<number>('getSlot', [{ commitment }], {
      methodClass,
      isInconclusive: (answer) => typeof answer === 'number' && answer < atLeast,
    });
    return BigInt(slot);
  }

  /** A node answers alike for a skipped slot and for a block it lacks; the next block's parent tells. */
  private async readFinalHashFromNextBlock(slot: bigint, unread: unknown): Promise<string | null> {
    const from = slot + 1n;
    const [next] = await this.listHeights(from, from + BigInt(SKIPPED_SLOT_LOOKAHEAD), PROOF_READ);
    if (next === undefined) throw unread;
    const { parentSlot, previousBlockhash } = await this.getBlock(next, 'none', PROOF_READ);
    if (parentSlot > Number(slot)) throw unread;
    return parentSlot === Number(slot) ? previousBlockhash : null;
  }

  private async getBlock<Transaction>(
    slot: bigint,
    transactionDetails: 'none' | 'accounts' | 'full',
    { commitment, methodClass } = LIVE_READ,
  ): Promise<RpcBlock<Transaction>> {
    const { value } = await this.pool.jsonRpc<RpcBlock<Transaction>>(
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
      (block: RpcBlock | null) =>
        typeof block?.blockhash === 'string' && BigInt(block.parentSlot) < slot,
    );
    return value;
  }
}

function toHeader(slot: bigint, block: RpcBlock): BlockHeader {
  return {
    number: slot,
    hash: block.blockhash,
    parentHash: block.previousBlockhash,
    parentNumber: BigInt(block.parentSlot),
    time: block.blockTime ? new Date(block.blockTime * 1000) : new Date(),
  };
}

function toBalanceChanges(
  accountKeys: readonly string[],
  meta: RpcSolanaBalances,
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
