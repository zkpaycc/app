import type { CompanyAnswer } from '@app/chain';
import type {
  BlockData,
  BlockHeader,
  BlockMoves,
  BlockScanner,
  TransactionMoves,
  TransactionQuestion,
  TransactionView,
} from '../../core/adapter.js';
import { listBalanceChanges } from './solana-balances.js';
import type { FinalSlotRule } from './solana-finality.js';
import type { SolanaRecordReader } from './solana-records.js';
import type { RpcBlock, RpcLocatedTransaction, SolanaBlockRpc } from './solana-rpc.js';
import { readSolanaSweeps, type SolanaSweep } from './solana-sweeps.js';
import {
  accountKeysOf,
  metaOf,
  toSolanaBalances,
  toSolanaTransaction,
  type RpcSolanaMeta,
  type RpcSolanaTransaction,
} from './solana-transaction.js';

interface RpcTransaction {
  readonly transaction: { readonly signatures: readonly string[] };
  readonly meta: RpcSolanaMeta | null;
}

interface RpcAccountsTransaction extends RpcTransaction {
  readonly transaction: RpcTransaction['transaction'] & {
    readonly accountKeys: readonly { readonly pubkey: string }[];
  };
}

export class SolanaScanner implements BlockScanner {
  constructor(
    private readonly rpc: SolanaBlockRpc,
    private readonly records: SolanaRecordReader,
    private readonly programIds: ReadonlySet<string>,
    private readonly finalSlots: FinalSlotRule,
  ) {}

  tip(atLeast: bigint): Promise<bigint> {
    return this.rpc.readTip(atLeast);
  }

  finalHeight(): Promise<bigint> {
    return this.rpc.readFinalSlot(this.finalSlots);
  }

  listHeights(from: bigint, to: bigint): Promise<readonly bigint[]> {
    return this.rpc.listSlots(from, to);
  }

  /** A block that can hold sweeps is read again in full, and then all of it comes from that node. */
  async readBlock(slot: bigint): Promise<BlockData> {
    return (await this.readWithoutSweeps(slot)) ?? (await this.readInFull(slot));
  }

  viewTransaction({
    txHash,
    besides,
  }: TransactionQuestion): AsyncIterable<CompanyAnswer<TransactionView>> {
    return this.rpc.viewTransaction(
      txHash,
      this.finalSlots,
      besides,
      ({ finalSlot, transaction }) => ({
        finalHeight: finalSlot,
        found: transaction && this.toFound(transaction),
      }),
    );
  }

  private toFound(tx: RpcLocatedTransaction): TransactionMoves {
    if (!tx.blockTime) throw new Error(`Transaction ${txHashOf(tx)} came without its time`);
    return { height: BigInt(tx.slot), time: toDate(tx.blockTime), ...this.readMoves([tx]) };
  }

  /** `null` when our program is among the accounts of a transaction. */
  private readWithoutSweeps(slot: bigint): Promise<BlockData | null> {
    return this.rpc.readBlock(
      slot,
      'accounts',
      (block: RpcBlock<RpcAccountsTransaction>, providerName) => {
        const transactions = block.transactions.filter(isSuccessful).map((tx) => {
          const accountKeys = tx.transaction.accountKeys.map(({ pubkey }) => pubkey);
          return { tx, accountKeys };
        });
        if (transactions.some(({ accountKeys }) => this.isProgramAmong(accountKeys))) return null;
        const moves = this.records.read(
          transactions.map(({ tx, accountKeys }) => ({
            txHash: txHashOf(tx),
            accountKeys,
            changes: listBalanceChanges(toSolanaBalances(accountKeys, metaOf(tx))),
            sweeps: [],
          })),
        );
        return { header: toHeader(slot, block), providerName, ...moves };
      },
    );
  }

  private readInFull(slot: bigint): Promise<BlockData> {
    return this.rpc.readBlock(
      slot,
      'full',
      (block: RpcBlock<RpcSolanaTransaction>, providerName) => ({
        header: toHeader(slot, block),
        providerName,
        ...this.readMoves(block.transactions),
      }),
    );
  }

  private readMoves(transactions: readonly RpcSolanaTransaction[]): BlockMoves {
    return this.records.read(
      transactions.filter(isSuccessful).map((tx) => {
        const accountKeys = accountKeysOf(tx);
        return {
          txHash: txHashOf(tx),
          accountKeys,
          changes: listBalanceChanges(toSolanaBalances(accountKeys, metaOf(tx))),
          sweeps: this.sweepsOf(tx, accountKeys),
        };
      }),
    );
  }

  private sweepsOf(
    tx: RpcSolanaTransaction,
    accountKeys: readonly string[],
  ): readonly SolanaSweep[] {
    return this.isProgramAmong(accountKeys)
      ? readSolanaSweeps(toSolanaTransaction(tx), this.programIds)
      : [];
  }

  private isProgramAmong(accountKeys: readonly string[]): boolean {
    return accountKeys.some((key) => this.programIds.has(key));
  }
}

function toHeader(slot: bigint, block: RpcBlock<unknown>): BlockHeader {
  return {
    number: slot,
    hash: block.blockhash,
    parentHash: block.previousBlockhash,
    parentNumber: BigInt(block.parentSlot),
    time: toDate(block.blockTime),
  };
}

function toDate(seconds: number): Date {
  return new Date(seconds * 1_000);
}

function isSuccessful(tx: RpcTransaction): boolean {
  return metaOf(tx).err === null;
}

function txHashOf({ transaction: { signatures } }: RpcTransaction): string {
  const [txHash] = signatures;
  if (txHash === undefined) throw new Error('Solana transaction has no signature');
  return txHash;
}
