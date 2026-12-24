import type { JsonRpcBatchItemResult, RpcProviderPool } from '@app/chain';
import { createLogger, type StructuredLogger } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import { getAddress, zeroAddress } from 'viem';
import {
  buildEvmLogSource,
  buildEvmNativeTxSource,
  buildEvmTraceSource,
  type BlockHeader,
  type BlockScanner,
  type CandidateTransfer,
  type PaymentLookup,
  type ScannedBlock,
  type SweepFact,
} from './adapter.js';
import { EIP7708_SYSTEM_ADDRESS, readSweepLog, readTransferLog, type RpcLog } from './evm-logs.js';
import { isBelow, toHeader, toHex, type RpcBlock } from './evm-rpc.js';
import { readTracedCredits } from './evm-traces.js';

interface RpcReceipt {
  readonly transactionHash: string;
  readonly blockHash: string;
  readonly from: string;
  readonly status: string;
  readonly logs: readonly RpcLog[];
}

interface BlockContent {
  readonly header: BlockHeader;
  readonly transactions: RpcBlock['transactions'];
  readonly receipts: readonly RpcReceipt[];
}

/** A transfer to any address, before it is known whether that is a deposit. */
interface EvmCredit extends Omit<CandidateTransfer, 'payment' | 'internal' | 'from'> {
  readonly from: string | undefined;
  readonly to: string;
}

/** A log of a successful transaction. */
interface LocatedLog {
  readonly receipt: RpcReceipt;
  readonly log: RpcLog;
  /** Position in the transaction, which stays the same when a reorg moves it to another block. */
  readonly index: number;
}

export interface EvmScannerOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  /** Reads native coin sent by contracts from traces, on chains whose logs do not show it. */
  readonly enableTraces?: boolean;
  readonly logger?: StructuredLogger;
}

/** Reads a block and all its receipts with one request, however many deposits are watched. */
export class EvmScanner implements BlockScanner {
  private readonly network: string;
  private readonly pool: RpcProviderPool;
  private readonly enableTraces: boolean;
  private readonly logger: StructuredLogger;
  private readonly nativeAsset: string;
  private readonly eip7708Height: bigint | null;

  constructor({ network, pool, registry, enableTraces, logger }: EvmScannerOptions) {
    this.network = network;
    this.pool = pool;
    this.enableTraces = enableTraces ?? false;
    this.logger = logger ?? createLogger('monitor');
    this.nativeAsset =
      registry
        .getSnapshot()
        .assets.find((asset) => asset.network === network && asset.standard === 'native')?.id ??
      `${network}/slip44:60`;
    const capabilities = registry.getNetwork(network)?.capabilities as
      | Readonly<Record<string, unknown>>
      | undefined;
    const height = capabilities?.['eip7708Logs'];
    this.eip7708Height = typeof height === 'number' ? BigInt(height) : null;
  }

  async tip(atLeast: bigint): Promise<bigint> {
    const { value } = await this.pool.jsonRpc<string>(
      'eth_blockNumber',
      [],
      { methodClass: 'head', isInconclusive: (height) => isBelow(height, atLeast) },
      (height) => typeof height === 'string' && height.startsWith('0x'),
    );
    return BigInt(value);
  }

  async readBlock(height: bigint, payments: PaymentLookup): Promise<ScannedBlock> {
    const content = await this.readContent(height);
    const traced = await this.listTracedCredits(content);
    const credits = [...this.listCredits(content), ...(traced ?? [])];
    const sweeps = listLogs(content).flatMap(({ receipt, log, index }) => {
      const sweep = readSweepLog(log);
      return sweep === null ? [] : [{ receipt, index, sweep }];
    });
    const watched = await payments.byAddress([
      ...credits.map(({ to }) => to),
      ...sweeps.map(({ sweep }) => sweep.deposit),
    ]);

    const candidates = credits.flatMap(({ to, from, ...credit }): CandidateTransfer[] => {
      const payment = watched.get(to);
      if (payment === undefined) return [];
      const sender = from === undefined ? {} : { from: `${this.network}:${getAddress(from)}` };
      return [{ ...credit, ...sender, payment, internal: false }];
    });
    const sweepFacts = sweeps.flatMap(({ receipt, index, sweep }): SweepFact[] => {
      const { deposit, token, ...amounts } = sweep;
      const payment = watched.get(deposit);
      if (payment === undefined) return [];
      return [
        {
          ...amounts,
          payment,
          txHash: receipt.transactionHash.toLowerCase(),
          source: buildEvmLogSource(index),
          asset: token === zeroAddress ? this.nativeAsset : this.tokenAsset(token),
          sweptBy: getAddress(receipt.from),
        },
      ];
    });
    const block = { header: content.header, candidates, sweepFacts };
    return traced === null ? { ...block, mayMissPayments: true } : block;
  }

  /** Refuses receipts of another block, as a provider can have nodes on different forks. */
  private async readContent(height: bigint): Promise<BlockContent> {
    const { results } = await this.pool.jsonRpcBatch<RpcBlock | readonly RpcReceipt[] | null>(
      [
        { method: 'eth_getBlockByNumber', params: [toHex(height), !this.hasNativeLogs(height)] },
        { method: 'eth_getBlockReceipts', params: [toHex(height)] },
      ],
      { methodClass: 'block', requireCapability: 'blockReceipts', isInconclusive: lacksAnswer },
    );
    const [block, receipts] = results.map((answer) => (answer.ok ? answer.result : null)) as [
      RpcBlock | null,
      readonly RpcReceipt[] | null,
    ];
    if (!block || !receipts) {
      throw new Error(`No node of ${this.network} has block ${height.toString(10)}`);
    }
    const isComplete =
      BigInt(block.number) === height &&
      receipts.length === block.transactions.length &&
      receipts.every(({ blockHash }) => blockHash.toLowerCase() === block.hash.toLowerCase());
    if (!isComplete) {
      throw new Error(`The receipts of ${this.network} block ${height.toString(10)} do not fit it`);
    }
    return { header: toHeader(block), transactions: block.transactions, receipts };
  }

  private listCredits(content: BlockContent): EvmCredit[] {
    const { header, transactions, receipts } = content;
    const hasNativeLogs = this.hasNativeLogs(header.number);
    const succeeded = successfulHashes(receipts);
    const credits = listLogs(content).flatMap(({ receipt, log, index }): EvmCredit[] => {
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
          asset: isNative ? this.nativeAsset : this.tokenAsset(emitter),
          method: isNative ? 'eip7708' : 'log',
        },
      ];
    });
    if (hasNativeLogs) return credits;

    for (const tx of transactions) {
      if (typeof tx === 'string' || !tx.to || BigInt(tx.value) === 0n) continue;
      credits.push({
        txHash: tx.hash.toLowerCase(),
        source: buildEvmNativeTxSource(),
        from: tx.from,
        to: tx.to.toLowerCase(),
        amount: BigInt(tx.value),
        asset: this.nativeAsset,
        method: 'tx',
      });
    }
    return credits.filter(({ txHash }) => succeeded.has(txHash));
  }

  /** Returns `null` when no node could trace the block. */
  private async listTracedCredits(content: BlockContent): Promise<EvmCredit[] | null> {
    const { header, transactions, receipts } = content;
    if (!this.enableTraces || this.hasNativeLogs(header.number)) return [];
    const txHashes = transactions.map((tx) =>
      (typeof tx === 'string' ? tx : tx.hash).toLowerCase(),
    );
    try {
      const traced = await readTracedCredits(this.pool, header.hash, txHashes);
      const succeeded = successfulHashes(receipts);
      return traced
        .filter(({ txHash }) => succeeded.has(txHash))
        .map(({ txHash, path, from, to, value }) => ({
          txHash,
          source: buildEvmTraceSource(path),
          from,
          to,
          amount: value,
          asset: this.nativeAsset,
          method: 'trace',
        }));
    } catch (error) {
      this.logger.warn('monitor_trace_unread', {
        network: this.network,
        block: header.number.toString(10),
        error,
      });
      return null;
    }
  }

  private hasNativeLogs(height: bigint): boolean {
    return this.eip7708Height !== null && height >= this.eip7708Height;
  }

  private tokenAsset(contract: string): string {
    return `${this.network}/erc20:${contract}`;
  }
}

function listLogs({ receipts }: BlockContent): LocatedLog[] {
  return receipts
    .filter(isSuccessful)
    .flatMap((receipt) => receipt.logs.map((log, index) => ({ receipt, log, index })));
}

function successfulHashes(receipts: readonly RpcReceipt[]): ReadonlySet<string> {
  return new Set(
    receipts.filter(isSuccessful).map(({ transactionHash }) => transactionHash.toLowerCase()),
  );
}

function isSuccessful({ status }: RpcReceipt): boolean {
  return status === '0x1';
}

/** A node that lags has no answer for a block that exists, and some nodes serve no receipts. */
function lacksAnswer(results: unknown): boolean {
  return (results as readonly JsonRpcBatchItemResult[]).some(
    (answer) => !answer.ok || answer.result === null,
  );
}
