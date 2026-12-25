import {
  reachesHeight,
  resultOf,
  type BatchAnswers,
  type ProviderEntry,
  type RpcProviderPool,
} from '@app/chain';
import { getAddress, zeroAddress } from 'viem';
import {
  buildEvmLogSource,
  buildEvmNativeTxSource,
  type BlockHeader,
  type BlockScanner,
  type PaymentLookup,
  type ScannedBlock,
  type SweepFact,
  type WatchedPayment,
} from './adapter.js';
import { toCandidates, type EvmCredit } from './evm-credits.js';
import {
  EIP7708_SYSTEM_ADDRESS,
  readSweepLog,
  readTransferLog,
  type RpcLog,
  type SweepLog,
} from './evm-logs.js';
import type { EvmNetwork } from './evm-network.js';
import { toHeader, toQuantity, toHex, type RpcBlock, type RpcTransaction } from './evm-rpc.js';

interface RpcReceipt {
  readonly transactionHash: string;
  readonly blockHash: string;
  readonly from: string;
  readonly status: string;
  readonly logs: readonly RpcLog[];
}

type ContentAnswers = BatchAnswers<[RpcBlock | null, readonly RpcReceipt[] | null]>;

interface BlockContent {
  readonly header: BlockHeader;
  readonly transactions: RpcBlock['transactions'];
  readonly receipts: readonly RpcReceipt[];
}

/** A log of a successful transaction. */
interface LocatedLog {
  readonly receipt: RpcReceipt;
  readonly log: RpcLog;
  /** Position in the transaction, which stays the same when a reorg moves it to another block. */
  readonly index: number;
}

interface LocatedSweep extends Omit<LocatedLog, 'log'> {
  readonly sweep: SweepLog;
}

/** Reads a block and all its receipts with one request, however many deposits are watched. */
export class EvmScanner implements BlockScanner {
  constructor(
    private readonly network: EvmNetwork,
    private readonly pool: RpcProviderPool,
  ) {}

  tip(atLeast: bigint): Promise<bigint> {
    return this.pool.jsonRpc(
      'eth_blockNumber',
      [],
      { methodClass: 'head', ...reachesHeight(atLeast) },
      toQuantity,
    );
  }

  async readBlock(height: bigint, payments: PaymentLookup, hash?: string): Promise<ScannedBlock> {
    const { header, transactions, receipts } = await this.readContent(height, hash);
    const hasNativeLogs = this.network.hasNativeLogs(height);
    const logs = listLogs(receipts);
    const credits = [
      ...this.listLogCredits(logs, hasNativeLogs),
      ...(hasNativeLogs ? [] : this.listValueCredits(transactions, receipts)),
    ];
    const sweeps = logs.flatMap(({ log, ...place }): LocatedSweep[] => {
      const sweep = readSweepLog(log);
      return sweep === null ? [] : [{ ...place, sweep }];
    });
    const watched = await payments.byAddress([
      ...credits.map(({ to }) => to),
      ...sweeps.map(({ sweep }) => sweep.deposit),
    ]);
    return {
      header,
      candidates: toCandidates(this.network.id, credits, watched),
      sweepFacts: this.toSweepFacts(sweeps, watched),
      needsTrace: !hasNativeLogs,
    };
  }

  private async readContent(height: bigint, hash: string | undefined): Promise<BlockContent> {
    const withTransactions = !this.network.hasNativeLogs(height);
    const content = await this.pool.jsonRpcBatch(
      [
        hash === undefined
          ? { method: 'eth_getBlockByNumber', params: [toHex(height), withTransactions] }
          : { method: 'eth_getBlockByHash', params: [hash, withTransactions] },
        { method: 'eth_getBlockReceipts', params: [hash ?? toHex(height)] },
      ],
      {
        methodClass: 'block',
        isSuitable: servesReceipts,
        isInconclusive: (found) => found === null,
      },
      (answers: ContentAnswers) => toContent(height, answers),
    );
    if (content === null) {
      throw new Error(`No node of ${this.network.id} has block ${height.toString(10)}`);
    }
    return content;
  }

  private listLogCredits(logs: readonly LocatedLog[], hasNativeLogs: boolean): EvmCredit[] {
    return logs.flatMap(({ receipt, log, index }) => {
      const transfer = readTransferLog(log);
      if (transfer === null) return [];
      const { emitter, from, to, amount } = transfer;
      const isNative = hasNativeLogs && emitter === EIP7708_SYSTEM_ADDRESS;
      return [
        {
          txHash: receipt.transactionHash.toLowerCase(),
          source: buildEvmLogSource(index),
          from,
          to,
          amount,
          asset: isNative ? this.network.nativeAsset : this.network.tokenAsset(emitter),
          method: isNative ? 'eip7708' : 'log',
        },
      ];
    });
  }

  private listValueCredits(
    transactions: BlockContent['transactions'],
    receipts: readonly RpcReceipt[],
  ): EvmCredit[] {
    const succeeded = new Set(
      receipts.filter(isSuccessful).map(({ transactionHash }) => transactionHash.toLowerCase()),
    );
    return transactions.filter(sendsValue).flatMap(({ hash, from, to, value }) => {
      const txHash = hash.toLowerCase();
      if (!succeeded.has(txHash)) return [];
      return [
        {
          txHash,
          source: buildEvmNativeTxSource(),
          from,
          to: to.toLowerCase(),
          amount: BigInt(value),
          asset: this.network.nativeAsset,
          method: 'tx',
        },
      ];
    });
  }

  private toSweepFacts(
    sweeps: readonly LocatedSweep[],
    watched: ReadonlyMap<string, WatchedPayment>,
  ): SweepFact[] {
    return sweeps.flatMap(({ receipt, index, sweep }) => {
      const { deposit, token, ...amounts } = sweep;
      const payment = watched.get(deposit);
      if (payment === undefined) return [];
      return [
        {
          ...amounts,
          payment,
          txHash: receipt.transactionHash.toLowerCase(),
          source: buildEvmLogSource(index),
          asset: token === zeroAddress ? this.network.nativeAsset : this.network.tokenAsset(token),
          sweptBy: getAddress(receipt.from),
        },
      ];
    });
  }
}

/**
 * Returns nothing when the node does not have the block yet. Refuses receipts of another block, as a
 * provider can have nodes on different forks.
 */
function toContent(
  height: bigint,
  [blockAnswer, receiptsAnswer]: ContentAnswers,
): BlockContent | null {
  const block = resultOf(blockAnswer);
  const receipts = block && resultOf(receiptsAnswer);
  if (block === null || receipts === null) return null;
  const { hash, transactions } = block;
  const isComplete =
    BigInt(block.number) === height &&
    receipts.length === transactions.length &&
    receipts.every(({ blockHash }) => blockHash.toLowerCase() === hash.toLowerCase());
  if (!isComplete) throw new Error(`The receipts do not fit block ${height.toString(10)}`);
  return { header: toHeader(block), transactions, receipts };
}

function servesReceipts({ capabilities }: ProviderEntry): boolean {
  return capabilities.blockReceipts !== false;
}

function listLogs(receipts: readonly RpcReceipt[]): LocatedLog[] {
  return receipts
    .filter(isSuccessful)
    .flatMap((receipt) => receipt.logs.map((log, index) => ({ receipt, log, index })));
}

function isSuccessful({ status }: RpcReceipt): boolean {
  return status === '0x1';
}

function sendsValue(tx: string | RpcTransaction): tx is RpcTransaction & { readonly to: string } {
  return typeof tx !== 'string' && Boolean(tx.to) && BigInt(tx.value) > 0n;
}
