import {
  reachesHeight,
  resultOf,
  type BatchAnswers,
  type ProviderEntry,
  type RpcProviderPool,
} from '@app/chain';
import { getAddress, zeroAddress } from 'viem';
import type {
  BlockData,
  BlockHeader,
  BlockScanner,
  BlockSettlement,
  BlockTransfer,
} from '../../core/adapter.js';
import {
  buildEvmLogSource,
  buildEvmNativeTxSource,
  isNativeLog,
  readSweepLog,
  readTransferLog,
  type RpcLog,
  type SweepLog,
} from './evm-logs.js';
import type { EvmNetwork } from './evm-network.js';
import { toHeader, toHex, toQuantity, type RpcBlock, type RpcTransaction } from './evm-rpc.js';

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

/** Reads a block and all its receipts with one request, returning pure generic block data. */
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

  async readBlock(height: bigint, hash?: string): Promise<BlockData> {
    const { header, transactions, receipts } = await this.readContent(height, hash);
    const logs = listLogs(receipts);
    const hasNativeLogs = logs.some(({ log }) => isNativeLog(log));
    const transfers = [
      ...this.listLogTransfers(logs),
      ...(hasNativeLogs ? [] : this.listValueTransfers(transactions, receipts)),
    ];
    const settlements = logs.flatMap(({ log, ...place }): BlockSettlement[] => {
      const sweep = readSweepLog(log, this.network.factory);
      return sweep === null ? [] : [this.toSettlement({ ...place, sweep })];
    });
    return {
      header,
      transfers,
      settlements,
      needsTrace: !hasNativeLogs && !this.network.expectsNativeLogs(height),
    };
  }

  private async readContent(height: bigint, hash: string | undefined): Promise<BlockContent> {
    const withTransactions = !this.network.expectsNativeLogs(height);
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

  private listLogTransfers(logs: readonly LocatedLog[]): BlockTransfer[] {
    return logs.flatMap(({ receipt, log, index }) => {
      const transfer = readTransferLog(log, this.network.factory);
      if (transfer === null) return [];
      const { emitter, from, to, amount, isReceived, asset } = transfer;
      const isNative = isNativeLog(log);
      const resolvedAsset = isReceived
        ? asset === null || asset === undefined
          ? this.network.nativeAsset
          : this.network.tokenAsset(asset)
        : isNative
          ? this.network.nativeAsset
          : this.network.tokenAsset(emitter);
      return [
        {
          txHash: receipt.transactionHash.toLowerCase(),
          source: buildEvmLogSource(index),
          from: `${this.network.id}:${getAddress(from)}`,
          to,
          amount,
          asset: resolvedAsset,
          method: isNative ? 'eip7708' : 'log',
        },
      ];
    });
  }

  private listValueTransfers(
    transactions: BlockContent['transactions'],
    receipts: readonly RpcReceipt[],
  ): BlockTransfer[] {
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
          from: `${this.network.id}:${getAddress(from)}`,
          to: to.toLowerCase(),
          amount: BigInt(value),
          asset: this.network.nativeAsset,
          method: 'tx',
        },
      ];
    });
  }

  private toSettlement({ receipt, index, sweep }: LocatedSweep): BlockSettlement {
    const { deposit, token, kind, merchantAmount, feeAmount, feeTo } = sweep;
    return {
      txHash: receipt.transactionHash.toLowerCase(),
      source: buildEvmLogSource(index),
      address: deposit,
      asset: token === zeroAddress ? this.network.nativeAsset : this.network.tokenAsset(token),
      kind: kind === 'swept' ? 'settled' : 'deferred',
      payoutAmount: merchantAmount,
      feeAmount,
      ...(feeTo === undefined ? {} : { feeTo }),
      executor: getAddress(receipt.from),
    };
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
