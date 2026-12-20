import type { RpcProviderPool } from '@app/chain';
import type { RegistryClient } from '@zkpay/registry';
import {
  decodeEventLog,
  getAddress,
  parseAbiItem,
  toEventSelector,
  type Hex,
} from 'viem';
import {
  buildEvmLogSource,
  buildEvmNativeTxSource,
  buildEvmTraceSource,
  type BlockHeader,
  type BlockRef,
  type CandidateTransfer,
  type FamilyAdapter,
  type SweepFact,
  type WatchSet,
} from './adapter.js';

const ERC20_TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const EIP7708_SYSTEM_ADDRESS = '0xfffffffffffffffffffffffffffffffffffffffe';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const SWEPT_ABI = parseAbiItem(
  'event Swept(address indexed asset, address indexed destination, uint256 amount, uint256 fee, bool feeToTreasury)',
);
const PAYOUT_DEFERRED_ABI = parseAbiItem(
  'event PayoutDeferred(address indexed asset, uint256 amount)',
);
const SWEPT_TOPIC = toEventSelector(SWEPT_ABI).toLowerCase();
const PAYOUT_DEFERRED_TOPIC = toEventSelector(PAYOUT_DEFERRED_ABI).toLowerCase();

interface RpcBlock {
  readonly number?: string;
  readonly hash?: string;
  readonly parentHash?: string;
  readonly timestamp?: string;
  readonly transactions?: Array<{
    readonly hash?: string;
    readonly from?: string;
    readonly to?: string | null;
    readonly value?: string;
  }>;
}

interface RpcLog {
  readonly address?: string;
  readonly topics?: readonly string[];
  readonly data?: string;
  readonly transactionHash?: string;
  readonly logIndex?: string;
  readonly blockHash?: string;
  readonly removed?: boolean;
}

interface RpcReceipt {
  readonly transactionHash?: string;
  readonly from?: string;
  readonly status?: string;
  readonly logs?: readonly RpcLog[];
}

interface CallTraceFrame {
  readonly type?: string;
  readonly from?: string;
  readonly to?: string;
  readonly value?: string;
  readonly error?: string;
  readonly calls?: readonly CallTraceFrame[];
}

interface BlockTraceEntry {
  readonly txHash?: string;
  readonly result?: CallTraceFrame;
}

function hexAddressToBytes20(addr: string): Uint8Array {
  const clean = addr.replace(/^0x/i, '').toLowerCase();
  return Uint8Array.from(Buffer.from(clean, 'hex'));
}

function parseTopicAddress(topic: string): string | null {
  if (!/^0x[0-9a-fA-F]{64}$/.test(topic)) return null;
  return `0x${topic.slice(26).toLowerCase()}`;
}

function findTxLocalLogIndex(receipt: RpcReceipt, targetLog: RpcLog): number {
  const logs = receipt.logs ?? [];
  for (let i = 0; i < logs.length; i += 1) {
    const candidate = logs[i];
    if (
      candidate !== undefined &&
      targetLog.logIndex !== undefined &&
      candidate.logIndex === targetLog.logIndex
    ) {
      return i;
    }
  }
  return 0;
}

function walkTraceFrames(
  frame: CallTraceFrame,
  path: readonly number[],
  ancestorFailed: boolean,
  out: Array<{
    readonly path: readonly number[];
    readonly from: string | undefined;
    readonly to: string;
    readonly value: bigint;
  }>,
): void {
  const failed = ancestorFailed || (frame.error !== undefined && frame.error.length > 0);
  if (!failed && path.length > 0) {
    const callType = (frame.type ?? '').toUpperCase();
    const movesValue =
      callType === 'CALL' ||
      callType === 'CREATE' ||
      callType === 'CREATE2' ||
      callType === 'SELFDESTRUCT';
    const val = frame.value !== undefined && frame.value !== '0x' ? BigInt(frame.value) : 0n;
    if (movesValue && val > 0n && typeof frame.to === 'string' && /^0x[0-9a-fA-F]{40}$/.test(frame.to)) {
      out.push({
        path,
        from: frame.from,
        to: frame.to.toLowerCase(),
        value: val,
      });
    }
  }
  const children = frame.calls ?? [];
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child !== undefined) {
      walkTraceFrames(child, [...path, i], failed, out);
    }
  }
}

export interface EvmMonitorAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly enableTraces?: boolean;
}

/**
 * EVM block-follower monitor adapter (`MON-04`, `MON-05`, `SWP-05`, `D-63`, `D-64`, `D-83`):
 * - Token credits from `eth_getLogs` by `blockHash` (strict 3-topic 32-byte ERC-20 shape; ignores ERC-721).
 * - Native credits from EIP-7708 system-address logs at/after activation height, OR top-level `tx` +
 *   optional `debug_traceBlockByHash` internal value frames (with reverted-ancestor exclusion) below it.
 * - Transaction-local `log:<i>` indices (rule 1: immune to reorg block-index shifts).
 * - `Swept` & `PayoutDeferred` sweep facts decoded from watched deposit logs for `SWP-05`.
 */
export class EvmMonitorAdapter implements FamilyAdapter {
  readonly family = 'eip155';
  readonly network: string;
  readonly mode = 'block_follower' as const;

  private readonly pool: RpcProviderPool;
  private readonly registry: RegistryClient;
  private readonly enableTraces: boolean;
  private readonly tokenContractsLower: readonly string[];
  private readonly nativeAssetId: string;
  private readonly eip7708ActivationHeight: bigint | null;

  constructor(options: EvmMonitorAdapterOptions) {
    this.network = options.network;
    this.pool = options.pool;
    this.registry = options.registry;
    this.enableTraces = options.enableTraces ?? false;

    const snapshot = options.registry.getSnapshot();
    const contracts: string[] = [];
    let nativeId = `${options.network}/slip44:60`;
    for (const asset of snapshot.assets) {
      if (asset.network !== options.network) continue;
      if (asset.standard === 'native' || asset.contract === null) {
        nativeId = asset.id;
      } else if (asset.contract.startsWith('0x')) {
        contracts.push(asset.contract.toLowerCase());
      }
    }
    this.tokenContractsLower = contracts;
    this.nativeAssetId = nativeId;

    const net = options.registry.getNetwork(options.network);
    const eip7708 = net?.capabilities['eip7708Logs'];
    this.eip7708ActivationHeight =
      typeof eip7708 === 'number' && Number.isInteger(eip7708) && eip7708 >= 0
        ? BigInt(eip7708)
        : null;
  }

  private async fetchBlockByTag(tag: string): Promise<BlockRef> {
    const { value: blk } = await this.pool.jsonRpc<RpcBlock | null>(
      'eth_getBlockByNumber',
      [tag, false],
      { methodClass: 'head' },
    );
    if (blk === null || blk.number === undefined || blk.hash === undefined) {
      throw new Error(`Provider returned null block for tag "${tag}" on ${this.network}`);
    }
    return { number: BigInt(blk.number), hash: blk.hash.toLowerCase() };
  }

  async tip(): Promise<BlockRef> {
    return this.fetchBlockByTag('latest');
  }

  async finalHead(): Promise<BlockRef> {
    const net = this.registry.getNetwork(this.network);
    const policy = net?.finality;
    if (policy?.kind === 'tag' && typeof policy.value === 'string') {
      try {
        return await this.fetchBlockByTag(policy.value);
      } catch {
        // Fallback for local Anvil chains that may not return safe/finalized tags until mined
        return this.tip();
      }
    }
    const latest = await this.tip();
    const depth =
      policy?.kind === 'depth' && typeof policy.value === 'number'
        ? BigInt(Math.max(0, policy.value))
        : 0n;
    const finalNum = latest.number > depth ? latest.number - depth : 0n;
    const hdr = await this.block(finalNum);
    return hdr !== null ? { number: hdr.number, hash: hdr.hash } : latest;
  }

  async block(ref: bigint | BlockRef): Promise<BlockHeader | null> {
    const height = typeof ref === 'bigint' ? ref : ref.number;
    const hexNum = `0x${height.toString(16)}`;
    const { value: blk } = await this.pool.jsonRpc<RpcBlock | null>(
      'eth_getBlockByNumber',
      [hexNum, false],
      { methodClass: 'block' },
    );
    if (
      blk === null ||
      blk.number === undefined ||
      blk.hash === undefined ||
      blk.parentHash === undefined ||
      blk.timestamp === undefined
    ) {
      return null;
    }
    return {
      number: BigInt(blk.number),
      hash: blk.hash.toLowerCase(),
      parentHash: blk.parentHash.toLowerCase(),
      time: new Date(Number(BigInt(blk.timestamp)) * 1000),
    };
  }

  private async getReceiptCached(
    txHash: string,
    cache: Map<string, RpcReceipt | null>,
  ): Promise<RpcReceipt | null> {
    const lower = txHash.toLowerCase();
    if (cache.has(lower)) {
      return cache.get(lower) ?? null;
    }
    const { value: receipt } = await this.pool.jsonRpc<RpcReceipt | null>(
      'eth_getTransactionReceipt',
      [lower],
      { methodClass: 'block' },
    );
    cache.set(lower, receipt);
    return receipt;
  }

  async scan(header: BlockHeader, watch: WatchSet): Promise<CandidateTransfer[]> {
    const out: CandidateTransfer[] = [];
    const receiptCache = new Map<string, RpcReceipt | null>();
    const useEip7708 =
      this.eip7708ActivationHeight !== null && header.number >= this.eip7708ActivationHeight;

    // 1. Registry token Transfer logs (+ EIP-7708 system address when active) by blockHash
    const logAddresses = [...this.tokenContractsLower];
    if (useEip7708) {
      logAddresses.push(EIP7708_SYSTEM_ADDRESS);
    }

    if (logAddresses.length > 0) {
      const { value: logs } = await this.pool.jsonRpc<RpcLog[]>(
        'eth_getLogs',
        [
          {
            blockHash: header.hash,
            address: logAddresses,
            topics: [ERC20_TRANSFER_TOPIC],
          },
        ],
        { methodClass: 'block' },
      );

      for (const log of logs) {
        if (log.removed === true) continue;
        if (
          log.address === undefined ||
          log.transactionHash === undefined ||
          log.topics === undefined ||
          log.topics.length !== 3 ||
          log.data === undefined ||
          log.data.length !== 66
        ) {
          // Strict ERC-20 shape: 3 topics + 32-byte data (rejects ERC-721 4-topic logs!)
          continue;
        }
        const recipient = parseTopicAddress(log.topics[2] ?? '');
        if (recipient === null) continue;
        const watched = watch.lookup(recipient);
        if (watched === undefined) continue;

        const txHash = log.transactionHash.toLowerCase();
        const receipt = await this.getReceiptCached(txHash, receiptCache);
        if (receipt === null || receipt.status !== '0x1') continue;

        const amount = BigInt(log.data);
        if (amount <= 0n) continue;

        const senderRaw = parseTopicAddress(log.topics[1] ?? '');
        const senderCaip10 =
          senderRaw !== null ? `${this.network}:${getAddress(senderRaw)}` : undefined;
        const emitterLower = log.address.toLowerCase();
        const isEip7708Native = useEip7708 && emitterLower === EIP7708_SYSTEM_ADDRESS;
        const assetCaip19 = isEip7708Native
          ? this.nativeAssetId
          : `${this.network}/erc20:${emitterLower}`;
        const localIdx = findTxLocalLogIndex(receipt, log);

        out.push({
          network: this.network,
          txHash,
          source: buildEvmLogSource(localIdx),
          blockNumber: header.number,
          blockHash: header.hash,
          blockTime: header.time,
          deposit: getAddress(recipient),
          depositBytes: hexAddressToBytes20(recipient),
          ...(senderCaip10 !== undefined ? { from: senderCaip10 } : {}),
          asset: assetCaip19,
          amount,
          succeeded: true,
          internal: false,
          method: isEip7708Native ? 'eip7708' : 'log',
        });
      }
    }

    // 2. Native value transfers below EIP-7708 activation height (`tx` + optional `trace:<path>`)
    if (!useEip7708) {
      const { value: fullBlock } = await this.pool.jsonRpc<RpcBlock | null>(
        'eth_getBlockByHash',
        [header.hash, true],
        { methodClass: 'block' },
      );

      for (const tx of fullBlock?.transactions ?? []) {
        if (
          tx.hash === undefined ||
          tx.to === undefined ||
          tx.to === null ||
          tx.value === undefined
        ) {
          continue;
        }
        const value = BigInt(tx.value);
        if (value <= 0n) continue;

        const toLower = tx.to.toLowerCase();
        const watched = watch.lookup(toLower);
        if (watched === undefined) continue;

        const txHash = tx.hash.toLowerCase();
        const receipt = await this.getReceiptCached(txHash, receiptCache);
        if (receipt === null || receipt.status !== '0x1') continue;

        const fromCaip10 =
          tx.from !== undefined ? `${this.network}:${getAddress(tx.from)}` : undefined;

        out.push({
          network: this.network,
          txHash,
          source: buildEvmNativeTxSource(),
          blockNumber: header.number,
          blockHash: header.hash,
          blockTime: header.time,
          deposit: getAddress(toLower),
          depositBytes: hexAddressToBytes20(toLower),
          ...(fromCaip10 !== undefined ? { from: fromCaip10 } : {}),
          asset: this.nativeAssetId,
          amount: value,
          succeeded: true,
          internal: false,
          method: 'tx',
        });
      }

      if (this.enableTraces) {
        try {
          const { value: traces } = await this.pool.jsonRpc<BlockTraceEntry[]>(
            'debug_traceBlockByHash',
            [header.hash, { tracer: 'callTracer' }],
            { methodClass: 'trace', requireCapability: 'trace' },
          );
          for (const entry of traces) {
            if (entry.txHash === undefined || entry.result === undefined) continue;
            const txHash = entry.txHash.toLowerCase();
            const receipt = await this.getReceiptCached(txHash, receiptCache);
            if (receipt === null || receipt.status !== '0x1') continue;

            const innerCredits: Array<{
              readonly path: readonly number[];
              readonly from: string | undefined;
              readonly to: string;
              readonly value: bigint;
            }> = [];
            walkTraceFrames(entry.result, [], false, innerCredits);
            for (const c of innerCredits) {
              const watched = watch.lookup(c.to);
              if (watched === undefined) continue;
              const fromCaip10 =
                c.from !== undefined ? `${this.network}:${getAddress(c.from)}` : undefined;
              out.push({
                network: this.network,
                txHash,
                source: buildEvmTraceSource(c.path),
                blockNumber: header.number,
                blockHash: header.hash,
                blockTime: header.time,
                deposit: getAddress(c.to),
                depositBytes: hexAddressToBytes20(c.to),
                ...(fromCaip10 !== undefined ? { from: fromCaip10 } : {}),
                asset: this.nativeAssetId,
                amount: c.value,
                succeeded: true,
                internal: false,
                method: 'trace',
              });
            }
          }
        } catch {
          // Trace provider unavailable or unsupported on this chain
        }
      }
    }

    return out;
  }

  /**
   * Scans non-registry token Transfer logs to hot deposits over `[fromBlock, toBlock]` (`MON-04`, `D-173`).
   */
  async scanUnknownTokens(
    fromBlock: bigint,
    toBlock: bigint,
    watch: WatchSet,
  ): Promise<CandidateTransfer[]> {
    const hotDeposits = watch.hot();
    if (hotDeposits.length === 0) return [];

    const topics2 = hotDeposits.map(
      (d) => `0x000000000000000000000000${d.deposit.slice(2).toLowerCase()}`,
    );
    const registrySet = new Set(this.tokenContractsLower);
    registrySet.add(EIP7708_SYSTEM_ADDRESS);

    const { value: logs } = await this.pool.jsonRpc<RpcLog[]>(
      'eth_getLogs',
      [
        {
          fromBlock: `0x${fromBlock.toString(16)}`,
          toBlock: `0x${toBlock.toString(16)}`,
          topics: [ERC20_TRANSFER_TOPIC, null, topics2],
        },
      ],
      { methodClass: 'block' },
    );

    const out: CandidateTransfer[] = [];
    const receiptCache = new Map<string, RpcReceipt | null>();
    for (const log of logs) {
      if (log.removed === true || log.address === undefined || log.transactionHash === undefined) {
        continue;
      }
      const emitterLower = log.address.toLowerCase();
      if (registrySet.has(emitterLower)) continue;
      if (log.topics === undefined || log.topics.length !== 3 || log.data === undefined || log.data.length !== 66) {
        continue;
      }
      const recipient = parseTopicAddress(log.topics[2] ?? '');
      if (recipient === null) continue;
      const receipt = await this.getReceiptCached(log.transactionHash, receiptCache);
      if (receipt === null || receipt.status !== '0x1') continue;

      const amount = BigInt(log.data);
      if (amount <= 0n) continue;

      const hdr = log.blockHash !== undefined ? await this.block(fromBlock) : null;
      const localIdx = findTxLocalLogIndex(receipt, log);
      out.push({
        network: this.network,
        txHash: log.transactionHash.toLowerCase(),
        source: buildEvmLogSource(localIdx),
        blockNumber: hdr?.number ?? fromBlock,
        blockHash: (log.blockHash ?? hdr?.hash ?? '0x').toLowerCase(),
        blockTime: hdr?.time ?? new Date(),
        deposit: getAddress(recipient),
        depositBytes: hexAddressToBytes20(recipient),
        asset: `${this.network}/erc20:${emitterLower}`,
        amount,
        succeeded: true,
        internal: false,
        method: 'log',
      });
    }
    return out;
  }

  /**
   * Decodes `Swept` and `PayoutDeferred` logs emitted by watched deposit addresses in `header` (`SWP-05`).
   */
  async sweepFacts(header: BlockHeader, watch: WatchSet): Promise<SweepFact[]> {
    const { value: logs } = await this.pool.jsonRpc<RpcLog[]>(
      'eth_getLogs',
      [
        {
          blockHash: header.hash,
          topics: [[SWEPT_TOPIC, PAYOUT_DEFERRED_TOPIC]],
        },
      ],
      { methodClass: 'block' },
    );

    const out: SweepFact[] = [];
    const receiptCache = new Map<string, RpcReceipt | null>();

    for (const log of logs) {
      if (
        log.removed === true ||
        log.address === undefined ||
        log.transactionHash === undefined ||
        log.topics === undefined ||
        log.topics.length === 0 ||
        log.data === undefined
      ) {
        continue;
      }
      const emitterLower = log.address.toLowerCase();
      // Trust emitter address: ONLY factory can put code at a watched deposit address (`monitor.md`)
      const watched = watch.lookup(emitterLower);
      if (watched === undefined) continue;

      const txHash = log.transactionHash.toLowerCase();
      const receipt = await this.getReceiptCached(txHash, receiptCache);
      if (receipt === null || receipt.status !== '0x1') continue;

      const topic0 = (log.topics[0] ?? '').toLowerCase();
      const localIdx = findTxLocalLogIndex(receipt, log);
      const sweptBy = receipt.from !== undefined ? getAddress(receipt.from) : undefined;

      if (topic0 === SWEPT_TOPIC) {
        try {
          const decoded = decodeEventLog({
            abi: [SWEPT_ABI],
            data: log.data as Hex,
            topics: log.topics as [Hex, ...Hex[]],
          });
          const assetAddr = decoded.args.asset.toLowerCase();
          const assetCaip19 =
            assetAddr === ZERO_ADDRESS
              ? this.nativeAssetId
              : `${this.network}/erc20:${assetAddr}`;
          out.push({
            network: this.network,
            txHash,
            source: buildEvmLogSource(localIdx),
            blockNumber: header.number,
            blockHash: header.hash,
            blockTime: header.time,
            deposit: getAddress(emitterLower),
            depositBytes: hexAddressToBytes20(emitterLower),
            asset: assetCaip19,
            kind: 'swept',
            merchantAmount: decoded.args.amount,
            feeAmount: decoded.args.fee,
            feeTo: decoded.args.feeToTreasury ? 'treasury' : 'destination',
            ...(sweptBy !== undefined ? { sweptBy } : {}),
          });
        } catch {
          // Malformed event shape ignored
        }
      } else if (topic0 === PAYOUT_DEFERRED_TOPIC) {
        try {
          const decoded = decodeEventLog({
            abi: [PAYOUT_DEFERRED_ABI],
            data: log.data as Hex,
            topics: log.topics as [Hex, ...Hex[]],
          });
          const assetAddr = decoded.args.asset.toLowerCase();
          const assetCaip19 =
            assetAddr === ZERO_ADDRESS
              ? this.nativeAssetId
              : `${this.network}/erc20:${assetAddr}`;
          out.push({
            network: this.network,
            txHash,
            source: buildEvmLogSource(localIdx),
            blockNumber: header.number,
            blockHash: header.hash,
            blockTime: header.time,
            deposit: getAddress(emitterLower),
            depositBytes: hexAddressToBytes20(emitterLower),
            asset: assetCaip19,
            kind: 'deferred',
            merchantAmount: decoded.args.amount,
            feeAmount: 0n,
            ...(sweptBy !== undefined ? { sweptBy } : {}),
          });
        } catch {
          // Malformed event shape ignored
        }
      }
    }

    return out;
  }
}
