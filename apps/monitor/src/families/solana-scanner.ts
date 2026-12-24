import type { BlockHeader, BlockScanner, PaymentLookup, ScannedBlock } from './adapter.js';
import type {
  SolanaBalanceChanges,
  SolanaOwnedTokenBalance,
  SolanaRecordReader,
} from './solana-records.js';
import type { RpcBlock, SolanaBlockRpc } from './solana-rpc.js';
import { readSolanaSweeps, type SolanaSweep } from './solana-sweeps.js';
import {
  toSolanaTransaction,
  type RpcSolanaBalances,
  type RpcSolanaTokenBalance,
  type RpcSolanaTransaction,
} from './solana-transaction.js';

/** A transaction of a block read without instructions. Its keys include the loaded addresses. */
interface RpcAccountsTransaction {
  readonly transaction: {
    readonly signatures: readonly string[];
    readonly accountKeys: readonly { readonly pubkey: string }[];
  };
  readonly meta: RpcSolanaBalances | null;
}

const NO_SWEEPS: ReadonlyMap<string, readonly SolanaSweep[]> = new Map();

/** Reads whole blocks, and those with a sweep a second time for their instructions. */
export class SolanaScanner implements BlockScanner {
  constructor(
    private readonly rpc: SolanaBlockRpc,
    private readonly records: SolanaRecordReader,
    private readonly programIds: ReadonlySet<string>,
  ) {}

  tip(atLeast: bigint): Promise<bigint> {
    return this.rpc.readSlot({ commitment: 'confirmed', methodClass: 'head' }, atLeast);
  }

  listHeights(from: bigint, to: bigint): Promise<readonly bigint[]> {
    return this.rpc.listSlots(from, to);
  }

  async readBlock(slot: bigint, payments: PaymentLookup): Promise<ScannedBlock> {
    const block = await this.rpc.getBlock<RpcAccountsTransaction>(slot, 'accounts');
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

  /** Sweeps show only in the instructions, so the block is read once more with all its details. */
  private async readSweeps(
    slot: bigint,
    blockhash: string,
  ): Promise<ReadonlyMap<string, readonly SolanaSweep[]>> {
    const block = await this.rpc.getBlock<RpcSolanaTransaction>(slot, 'full', {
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
