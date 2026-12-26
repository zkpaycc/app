import type { BlockHeader, BlockScanner, PaymentLookup, ScannedBlock } from './adapter.js';
import { listBalanceChanges } from './solana-balances.js';
import type { SolanaRecordReader } from './solana-records.js';
import type { RpcBlock, SolanaBlockRpc } from './solana-rpc.js';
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

/** Comes without instructions. Its keys include the loaded addresses. */
interface RpcAccountsTransaction extends RpcTransaction {
  readonly transaction: RpcTransaction['transaction'] & {
    readonly accountKeys: readonly { readonly pubkey: string }[];
  };
}

type SweepsByTransaction = ReadonlyMap<string, readonly SolanaSweep[]>;

const NO_SWEEPS: SweepsByTransaction = new Map();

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
    const { header, transactions } = await this.rpc.readBlock(
      slot,
      'accounts',
      (block: RpcBlock<RpcAccountsTransaction>) => ({
        header: toHeader(slot, block),
        transactions: block.transactions.filter(isSuccessful).map((tx) => {
          const accountKeys = tx.transaction.accountKeys.map(({ pubkey }) => pubkey);
          const balances = toSolanaBalances(accountKeys, metaOf(tx));
          return { txHash: txHashOf(tx), accountKeys, changes: listBalanceChanges(balances) };
        }),
      }),
    );
    const mayHoldSweeps = transactions.some(({ accountKeys }) => this.isProgramAmong(accountKeys));
    const sweeps = mayHoldSweeps ? await this.readSweeps(header) : NO_SWEEPS;
    return this.records.read(
      header,
      transactions.map((tx) => ({ ...tx, sweeps: sweeps.get(tx.txHash) ?? [] })),
      payments,
    );
  }

  /** Sweeps show only in the instructions, so the block is read once more with all its details. */
  private readSweeps({ number, hash }: BlockHeader): Promise<SweepsByTransaction> {
    return this.rpc.readBlock(number, 'full', (block: RpcBlock<RpcSolanaTransaction>) => {
      if (block.blockhash !== hash) throw new Error(`The node has another block ${String(number)}`);
      return new Map(
        block.transactions
          .filter((tx) => isSuccessful(tx) && this.isProgramAmong(accountKeysOf(tx)))
          .map((tx) => [txHashOf(tx), readSolanaSweeps(toSolanaTransaction(tx), this.programIds)]),
      );
    });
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
    time: new Date(block.blockTime * 1000),
  };
}

/** Nodes leave out what a transaction called when it failed before it ran. */
function isSuccessful(tx: RpcTransaction): boolean {
  return metaOf(tx).err === null;
}

function txHashOf({ transaction: { signatures } }: RpcTransaction): string {
  const [txHash] = signatures;
  if (txHash === undefined) throw new Error('Solana transaction has no signature');
  return txHash;
}
