import { getAddress, zeroAddress } from 'viem';
import type { BlockMoves, BlockSettlement, BlockTransfer } from '../../core/adapter.js';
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
import type { RpcBlock, RpcReceipt, RpcTransaction } from './evm-rpc.js';

interface LocatedLog {
  readonly receipt: RpcReceipt;
  readonly log: RpcLog;
  readonly index: number;
}

interface LocatedSweep extends Omit<LocatedLog, 'log'> {
  readonly sweep: SweepLog;
}

export class EvmRecordReader {
  constructor(private readonly network: EvmNetwork) {}

  /** Of a whole block, or of one transaction. */
  read(transactions: RpcBlock['transactions'], receipts: readonly RpcReceipt[]): BlockMoves {
    const logs = listLogs(receipts);
    const hasNativeLogs = logs.some(({ log }) => isNativeLog(log));
    return {
      transfers: [
        ...this.listLogTransfers(logs),
        ...(hasNativeLogs ? [] : this.listValueTransfers(transactions, receipts)),
      ],
      settlements: logs.flatMap(({ log, ...place }): BlockSettlement[] => {
        const sweep = readSweepLog(log, this.network.factory);
        return sweep === null ? [] : [this.toSettlement({ ...place, sweep })];
      }),
    };
  }

  private listLogTransfers(logs: readonly LocatedLog[]): BlockTransfer[] {
    return logs.flatMap(({ receipt, log, index }) => {
      const transfer = readTransferLog(log, this.network.factory);
      if (transfer === null) return [];
      const { emitter, from, to, amount, isReceived, asset } = transfer;
      const sentToken = isNativeLog(log) ? null : emitter;
      const token = isReceived ? asset : sentToken;
      return [
        {
          txHash: receipt.transactionHash.toLowerCase(),
          source: buildEvmLogSource(index),
          from: `${this.network.id}:${getAddress(from)}`,
          to,
          amount,
          asset: token == null ? this.network.nativeAsset : this.network.tokenAsset(token),
        },
      ];
    });
  }

  private listValueTransfers(
    transactions: RpcBlock['transactions'],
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
        },
      ];
    });
  }

  private toSettlement({ receipt, index, sweep }: LocatedSweep): BlockSettlement {
    const { deposit, token, kind, merchantAmount, feeAmount } = sweep;
    return {
      txHash: receipt.transactionHash.toLowerCase(),
      source: buildEvmLogSource(index),
      address: deposit,
      asset: token === zeroAddress ? this.network.nativeAsset : this.network.tokenAsset(token),
      kind: kind === 'swept' ? 'settled' : 'deferred',
      payoutAmount: merchantAmount,
      feeAmount,
      executor: `${this.network.id}:${getAddress(receipt.from)}`,
    };
  }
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
