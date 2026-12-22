import type { JsonRpcBatchCall, RpcProviderPool } from '@app/chain';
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
  type ScannedBlock,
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

interface RpcTx {
  readonly hash?: string;
  readonly from?: string;
  readonly to?: string | null;
  readonly value?: string;
}

interface RpcBlock {
  readonly number?: string;
  readonly hash?: string;
  readonly parentHash?: string;
  readonly timestamp?: string;
  readonly transactions?: readonly (string | RpcTx)[];
}

interface RpcLog {
  readonly address?: string;
  readonly topics?: readonly string[];
  readonly data?: string;
  readonly transactionHash?: string;
  readonly logIndex?: string;
  readonly blockNumber?: string;
  readonly blockHash?: string;
  readonly removed?: boolean;
}

interface RpcReceipt {
  readonly transactionHash?: string;
  readonly blockHash?: string;
  readonly blockNumber?: string;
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

function isMethodUnsupportedError(err: { readonly code?: number; readonly message?: string } | undefined): boolean {
  if (err === undefined) return false;
  if (err.code === -32601) return true;
  const msg = err.message ?? '';
  return /method not found|not whitelisted|does not exist|not supported|unsupported/i.test(msg);
}

function isNoAddressFilterRestrictedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /-32701|specify an address/i.test(msg);
}

function isLogRangeTooLargeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /more than|too many|range|exceed|limit|response size/i.test(msg);
}

function parseBlockHeader(blk: RpcBlock | null): BlockHeader | null {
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
    if (
      movesValue &&
      val > 0n &&
      typeof frame.to === 'string' &&
      /^0x[0-9a-fA-F]{40}$/.test(frame.to)
    ) {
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
  /** Number of blocks fetched per JSON-RPC HTTP batch (default `10`, capped by provider `maxBatchSize / 2`). */
  readonly batchBlocks?: number;
}

/**
 * Industry-scale `O(1)`-in-addresses EVM block-follower adapter (`MON-04`, `MON-05`, `SWP-05`, `D-63`, `D-64`, `D-83`):
 * - Scales identically from 10 to 10,000,000+ permanent deposit addresses via `WatchSet.mayContain()`
 *   Bloom pre-filtering (~50 ns, zero DB hits on non-matches).
 * - Primary path (12/14 launch EVM chains including Base, Eth, Arb, Polygon, BSC): batches
 *   `[eth_getBlockByNumber(h, !eip7708), eth_getBlockReceipts(h)]` in 1 HTTP POST per window chunk.
 *   Extracts native ETH, ALL ERC-20 transfers (registry + unknown/custom + EIP-7708), AND
 *   `Swept`/`PayoutDeferred` facts in ONE pass — zero `eth_getLogs` calls, zero per-tx receipt
 *   fetches, and zero finality-pass RPC calls.
 * - Automatic `-32601` fallback (e.g. AVAX/OP public RPCs): batches `eth_getBlockByNumber` + adaptive
 *   range `eth_getLogs` (auto-halving on >10k log limits) + receipts ONLY for matched transactions.
 * - Optional `debug_traceBlockByHash` runs strictly on trace-capable providers below EIP-7708 height.
 */
export class EvmMonitorAdapter implements FamilyAdapter {
  readonly family = 'eip155';
  readonly network: string;
  readonly mode = 'block_follower' as const;

  private readonly pool: RpcProviderPool;
  private readonly registry: RegistryClient;
  private readonly enableTraces: boolean;
  private readonly batchBlocks: number;
  private readonly tokenContractsLower: readonly string[];
  private readonly nativeAssetId: string;
  private readonly eip7708ActivationHeight: bigint | null;

  constructor(options: EvmMonitorAdapterOptions) {
    this.network = options.network;
    this.pool = options.pool;
    this.registry = options.registry;
    this.enableTraces = options.enableTraces ?? false;
    const maxFromPool = Math.max(1, Math.floor(options.pool.getMaxBatchSize() / 2));
    this.batchBlocks = Math.min(options.batchBlocks ?? 10, maxFromPool);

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
    const caps = net?.capabilities as Readonly<Record<string, unknown>> | undefined;
    const eip7708 = caps?.['eip7708Logs'];
    this.eip7708ActivationHeight =
      typeof eip7708 === 'number' && Number.isInteger(eip7708) && eip7708 >= 0
        ? BigInt(eip7708)
        : null;
  }

  private isEip7708Active(blockNumber: bigint): boolean {
    return this.eip7708ActivationHeight !== null && blockNumber >= this.eip7708ActivationHeight;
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
    const { value: hexNum } = await this.pool.jsonRpc<string>(
      'eth_blockNumber',
      [],
      { methodClass: 'head' },
      (v) => typeof v === 'string' && v.startsWith('0x'),
    );
    return { number: BigInt(hexNum), hash: '' };
  }

  async finalHead(knownTip?: BlockRef): Promise<BlockRef> {
    const net = this.registry.getNetwork(this.network);
    const policy = net?.finality;
    if (policy?.kind === 'tag' && typeof policy.value === 'string') {
      try {
        return await this.fetchBlockByTag(policy.value);
      } catch {
        // Fallback for local Anvil chains that may not expose safe/finalized tags until mined
        return knownTip ?? (await this.tip());
      }
    }
    const latest = knownTip ?? (await this.tip());
    const depth =
      policy?.kind === 'depth' && typeof policy.value === 'number'
        ? BigInt(Math.max(0, policy.value))
        : 0n;
    const finalNum = latest.number > depth ? latest.number - depth : 0n;
    return { number: finalNum, hash: '' };
  }

  async block(ref: bigint | BlockRef): Promise<BlockHeader | null> {
    const height = typeof ref === 'bigint' ? ref : ref.number;
    const hexNum = `0x${height.toString(16)}`;
    const { value: blk } = await this.pool.jsonRpc<RpcBlock | null>(
      'eth_getBlockByNumber',
      [hexNum, false],
      { methodClass: 'block' },
    );
    return parseBlockHeader(blk);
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

  private decodeSweepFactLog(
    log: RpcLog,
    localIdx: number,
    header: BlockHeader,
    txHash: string,
    sweptBy: string | undefined,
  ): SweepFact | null {
    if (
      log.address === undefined ||
      log.topics === undefined ||
      log.topics.length === 0 ||
      log.data === undefined
    ) {
      return null;
    }
    const emitterLower = log.address.toLowerCase();
    const topic0 = (log.topics[0] ?? '').toLowerCase();

    if (topic0 === SWEPT_TOPIC) {
      try {
        const decoded = decodeEventLog({
          abi: [SWEPT_ABI],
          data: log.data as Hex,
          topics: log.topics as [Hex, ...Hex[]],
        });
        const assetAddr = decoded.args.asset.toLowerCase();
        const assetCaip19 =
          assetAddr === ZERO_ADDRESS ? this.nativeAssetId : `${this.network}/erc20:${assetAddr}`;
        return {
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
        };
      } catch {
        return null;
      }
    }

    if (topic0 === PAYOUT_DEFERRED_TOPIC) {
      try {
        const decoded = decodeEventLog({
          abi: [PAYOUT_DEFERRED_ABI],
          data: log.data as Hex,
          topics: log.topics as [Hex, ...Hex[]],
        });
        const assetAddr = decoded.args.asset.toLowerCase();
        const assetCaip19 =
          assetAddr === ZERO_ADDRESS ? this.nativeAssetId : `${this.network}/erc20:${assetAddr}`;
        return {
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
        };
      } catch {
        return null;
      }
    }

    return null;
  }

  private async extractBlockFromReceipts(
    blk: RpcBlock,
    receipts: readonly RpcReceipt[],
    watch: WatchSet,
  ): Promise<ScannedBlock | null> {
    const header = parseBlockHeader(blk);
    if (header === null) return null;

    const txs = blk.transactions ?? [];
    if (receipts.length !== txs.length) {
      return null;
    }

    const receiptByTxHash = new Map<string, RpcReceipt>();
    for (const r of receipts) {
      if (r.blockHash !== undefined && r.blockHash.toLowerCase() !== header.hash) {
        return null;
      }
      if (r.transactionHash !== undefined) {
        receiptByTxHash.set(r.transactionHash.toLowerCase(), r);
      }
    }

    const useEip7708 = this.isEip7708Active(header.number);
    const candidates: CandidateTransfer[] = [];
    const sweepFacts: SweepFact[] = [];

    // 1. Top-level native value transfers (pre-EIP-7708 only; post-EIP-7708 arrives via receipt logs)
    if (!useEip7708) {
      for (const tx of txs) {
        if (typeof tx === 'string') continue;
        if (tx.hash === undefined || tx.to === undefined || tx.to === null || tx.value === undefined) {
          continue;
        }
        const toLower = tx.to.toLowerCase();
        if (!watch.mayContain(toLower)) continue;

        const value = BigInt(tx.value);
        if (value <= 0n) continue;

        const txHash = tx.hash.toLowerCase();
        const receipt = receiptByTxHash.get(txHash);
        if (receipt === undefined || receipt.status !== '0x1') continue;

        const watched = await watch.resolve(toLower);
        if (watched === undefined) continue;

        const fromCaip10 =
          tx.from !== undefined ? `${this.network}:${getAddress(tx.from)}` : undefined;

        candidates.push({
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
    }

    // 2. Single pass over every receipt's logs (ALL ERC-20s + EIP-7708 native + Swept/PayoutDeferred!)
    for (const receipt of receipts) {
      if (receipt.status !== '0x1' || receipt.transactionHash === undefined) continue;
      const txHash = receipt.transactionHash.toLowerCase();
      const sweptBy = receipt.from !== undefined ? getAddress(receipt.from) : undefined;
      const logs = receipt.logs ?? [];

      for (let i = 0; i < logs.length; i += 1) {
        const log = logs[i];
        if (
          log === undefined ||
          log.removed === true ||
          log.address === undefined ||
          log.topics === undefined ||
          log.topics.length === 0 ||
          log.data === undefined
        ) {
          continue;
        }
        const topic0 = (log.topics[0] ?? '').toLowerCase();

        // ERC-20 Transfer (registry + custom/unknown) and EIP-7708 native Transfer
        if (
          topic0 === ERC20_TRANSFER_TOPIC &&
          log.topics.length === 3 &&
          log.data.length === 66
        ) {
          const recipient = parseTopicAddress(log.topics[2] ?? '');
          if (recipient === null || !watch.mayContain(recipient)) continue;

          const amount = BigInt(log.data);
          if (amount <= 0n) continue;

          const watched = await watch.resolve(recipient);
          if (watched === undefined) continue;

          const senderRaw = parseTopicAddress(log.topics[1] ?? '');
          const senderCaip10 =
            senderRaw !== null ? `${this.network}:${getAddress(senderRaw)}` : undefined;
          const emitterLower = log.address.toLowerCase();
          const isEip7708Native = useEip7708 && emitterLower === EIP7708_SYSTEM_ADDRESS;
          const assetCaip19 = isEip7708Native
            ? this.nativeAssetId
            : `${this.network}/erc20:${emitterLower}`;

          candidates.push({
            network: this.network,
            txHash,
            source: buildEvmLogSource(i),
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
          continue;
        }

        // Swept / PayoutDeferred emitted from a watched deposit address
        if (topic0 === SWEPT_TOPIC || topic0 === PAYOUT_DEFERRED_TOPIC) {
          const emitterLower = log.address.toLowerCase();
          if (!watch.mayContain(emitterLower)) continue;
          const watched = await watch.resolve(emitterLower);
          if (watched === undefined) continue;
          const fact = this.decodeSweepFactLog(log, i, header, txHash, sweptBy);
          if (fact !== null) {
            sweepFacts.push(fact);
          }
        }
      }
    }

    // 3. Optional internal native traces on trace-capable providers below EIP-7708 activation height
    if (!useEip7708 && this.enableTraces) {
      await this.appendTracesForBlock(header, watch, receiptByTxHash, candidates);
    }

    return { header, candidates, sweepFacts };
  }

  private async appendTracesForBlock(
    header: BlockHeader,
    watch: WatchSet,
    receiptCache: Map<string, RpcReceipt | null>,
    out: CandidateTransfer[],
  ): Promise<void> {
    try {
      const { value: traces } = await this.pool.jsonRpc<BlockTraceEntry[]>(
        'debug_traceBlockByHash',
        [header.hash, { tracer: 'callTracer' }],
        { methodClass: 'trace', requireTrace: true },
      );
      for (const entry of traces) {
        if (entry.txHash === undefined || entry.result === undefined) continue;
        const innerCredits: Array<{
          readonly path: readonly number[];
          readonly from: string | undefined;
          readonly to: string;
          readonly value: bigint;
        }> = [];
        walkTraceFrames(entry.result, [], false, innerCredits);
        if (innerCredits.length === 0) continue;

        const txHash = entry.txHash.toLowerCase();
        let receipt: RpcReceipt | null | undefined;
        for (const c of innerCredits) {
          if (!watch.mayContain(c.to)) continue;
          const watched = await watch.resolve(c.to);
          if (watched === undefined) continue;

          if (receipt === undefined) {
            receipt = await this.getReceiptCached(txHash, receiptCache);
          }
          if (receipt === null || receipt.status !== '0x1') break;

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

  private async fetchLogsRangeAdaptive(
    fromBlock: bigint,
    toBlock: bigint,
    filter: { readonly address?: readonly string[]; readonly topics: readonly unknown[] },
  ): Promise<RpcLog[]> {
    try {
      const { value } = await this.pool.jsonRpc<RpcLog[]>(
        'eth_getLogs',
        [
          {
            fromBlock: `0x${fromBlock.toString(16)}`,
            toBlock: `0x${toBlock.toString(16)}`,
            ...(filter.address !== undefined ? { address: filter.address } : {}),
            topics: filter.topics,
          },
        ],
        { methodClass: 'block' },
      );
      return value;
    } catch (err) {
      if (toBlock > fromBlock && isLogRangeTooLargeError(err)) {
        const mid = fromBlock + (toBlock - fromBlock) / 2n;
        const left = await this.fetchLogsRangeAdaptive(fromBlock, mid, filter);
        const right = await this.fetchLogsRangeAdaptive(mid + 1n, toBlock, filter);
        return [...left, ...right];
      }
      throw err;
    }
  }

  /**
   * Automatic fallback for chains whose RPC does not expose `eth_getBlockReceipts` (e.g. AVAX/OP public):
   * 1 batched `eth_getBlockByNumber(h, true)` + 1 range `eth_getLogs` across the chunk + receipts ONLY for hits.
   */
  private async fetchChunkWithRangeLogs(
    heights: readonly bigint[],
    prefetchedBlocks: readonly (RpcBlock | null)[] | undefined,
    watch: WatchSet,
  ): Promise<readonly (ScannedBlock | null)[]> {
    const blocks: (RpcBlock | null)[] = [];
    if (prefetchedBlocks !== undefined && prefetchedBlocks.length === heights.length) {
      blocks.push(...prefetchedBlocks);
    } else {
      const calls: JsonRpcBatchCall[] = heights.map((h) => ({
        method: 'eth_getBlockByNumber',
        params: [`0x${h.toString(16)}`, !this.isEip7708Active(h)],
      }));
      const { results } = await this.pool.jsonRpcBatch<RpcBlock | null>(calls, {
        methodClass: 'block',
      });
      for (const r of results) {
        blocks.push(r.ok ? r.result : null);
      }
    }

    const headersByHeight = new Map<bigint, BlockHeader>();
    const validHeights: bigint[] = [];
    for (let i = 0; i < heights.length; i += 1) {
      const hdr = parseBlockHeader(blocks[i] ?? null);
      const h = heights[i];
      if (hdr !== null && h !== undefined) {
        headersByHeight.set(h, hdr);
        validHeights.push(h);
      }
    }

    if (validHeights.length === 0) {
      return heights.map(() => null);
    }

    const minH = validHeights[0] ?? 0n;
    const maxH = validHeights[validHeights.length - 1] ?? minH;
    const anyEip7708 = validHeights.some((h) => this.isEip7708Active(h));

    // Range `eth_getLogs` for registry tokens (+ EIP-7708 system address when active)
    const tokenAddresses = [...this.tokenContractsLower];
    if (anyEip7708) tokenAddresses.push(EIP7708_SYSTEM_ADDRESS);

    const tokenLogs =
      tokenAddresses.length > 0
        ? await this.fetchLogsRangeAdaptive(minH, maxH, {
            address: tokenAddresses,
            topics: [ERC20_TRANSFER_TOPIC],
          })
        : [];

    // Range `eth_getLogs` for Swept / PayoutDeferred (gracefully skipped if public node forbids no-address)
    let sweepLogs: RpcLog[] = [];
    try {
      sweepLogs = await this.fetchLogsRangeAdaptive(minH, maxH, {
        topics: [[SWEPT_TOPIC, PAYOUT_DEFERRED_TOPIC]],
      });
    } catch (err) {
      if (!isNoAddressFilterRestrictedError(err)) {
        throw err;
      }
    }

    const tokenLogsByBlock = new Map<string, RpcLog[]>();
    for (const log of tokenLogs) {
      if (log.removed === true || log.blockHash === undefined) continue;
      const bh = log.blockHash.toLowerCase();
      const list = tokenLogsByBlock.get(bh);
      if (list !== undefined) list.push(log);
      else tokenLogsByBlock.set(bh, [log]);
    }

    const sweepLogsByBlock = new Map<string, RpcLog[]>();
    for (const log of sweepLogs) {
      if (log.removed === true || log.blockHash === undefined) continue;
      const bh = log.blockHash.toLowerCase();
      const list = sweepLogsByBlock.get(bh);
      if (list !== undefined) list.push(log);
      else sweepLogsByBlock.set(bh, [log]);
    }

    const receiptCache = new Map<string, RpcReceipt | null>();
    const out: (ScannedBlock | null)[] = [];

    for (let i = 0; i < heights.length; i += 1) {
      const h = heights[i];
      const blk = blocks[i] ?? null;
      const header = h !== undefined ? headersByHeight.get(h) : undefined;
      if (header === undefined || blk === null) {
        out.push(null);
        continue;
      }

      const useEip7708 = this.isEip7708Active(header.number);
      const candidates: CandidateTransfer[] = [];
      const sweepFacts: SweepFact[] = [];

      // 1. Token + EIP-7708 logs
      for (const log of tokenLogsByBlock.get(header.hash) ?? []) {
        if (
          log.address === undefined ||
          log.transactionHash === undefined ||
          log.topics === undefined ||
          log.topics.length !== 3 ||
          log.data === undefined ||
          log.data.length !== 66
        ) {
          continue;
        }
        const recipient = parseTopicAddress(log.topics[2] ?? '');
        if (recipient === null || !watch.mayContain(recipient)) continue;
        const amount = BigInt(log.data);
        if (amount <= 0n) continue;

        const watched = await watch.resolve(recipient);
        if (watched === undefined) continue;

        const txHash = log.transactionHash.toLowerCase();
        const receipt = await this.getReceiptCached(txHash, receiptCache);
        if (receipt === null || receipt.status !== '0x1') continue;

        const senderRaw = parseTopicAddress(log.topics[1] ?? '');
        const senderCaip10 =
          senderRaw !== null ? `${this.network}:${getAddress(senderRaw)}` : undefined;
        const emitterLower = log.address.toLowerCase();
        const isEip7708Native = useEip7708 && emitterLower === EIP7708_SYSTEM_ADDRESS;
        const assetCaip19 = isEip7708Native
          ? this.nativeAssetId
          : `${this.network}/erc20:${emitterLower}`;
        const localIdx = findTxLocalLogIndex(receipt, log);

        candidates.push({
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

      // 2. Top-level native txs (below EIP-7708)
      if (!useEip7708) {
        for (const tx of blk.transactions ?? []) {
          if (typeof tx === 'string') continue;
          if (tx.hash === undefined || tx.to === undefined || tx.to === null || tx.value === undefined) {
            continue;
          }
          const toLower = tx.to.toLowerCase();
          if (!watch.mayContain(toLower)) continue;
          const value = BigInt(tx.value);
          if (value <= 0n) continue;

          const watched = await watch.resolve(toLower);
          if (watched === undefined) continue;

          const txHash = tx.hash.toLowerCase();
          const receipt = await this.getReceiptCached(txHash, receiptCache);
          if (receipt === null || receipt.status !== '0x1') continue;

          const fromCaip10 =
            tx.from !== undefined ? `${this.network}:${getAddress(tx.from)}` : undefined;
          candidates.push({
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
          await this.appendTracesForBlock(header, watch, receiptCache, candidates);
        }
      }

      // 3. Sweep facts
      for (const log of sweepLogsByBlock.get(header.hash) ?? []) {
        if (log.address === undefined || log.transactionHash === undefined) continue;
        const emitterLower = log.address.toLowerCase();
        if (!watch.mayContain(emitterLower)) continue;
        const watched = await watch.resolve(emitterLower);
        if (watched === undefined) continue;

        const txHash = log.transactionHash.toLowerCase();
        const receipt = await this.getReceiptCached(txHash, receiptCache);
        if (receipt === null || receipt.status !== '0x1') continue;

        const localIdx = findTxLocalLogIndex(receipt, log);
        const sweptBy = receipt.from !== undefined ? getAddress(receipt.from) : undefined;
        const fact = this.decodeSweepFactLog(log, localIdx, header, txHash, sweptBy);
        if (fact !== null) sweepFacts.push(fact);
      }

      out.push({ header, candidates, sweepFacts });
    }

    return out;
  }

  /**
   * Batch single-pass fetcher for `[fromHeight .. toHeight]` (`O(1)` in 10M+ watched addresses).
   */
  async fetchWindow(
    fromHeight: bigint,
    toHeight: bigint,
    watch: WatchSet,
  ): Promise<readonly (ScannedBlock | null)[]> {
    if (toHeight < fromHeight) return [];

    const allResults: (ScannedBlock | null)[] = [];
    const chunkSpan = BigInt(this.batchBlocks);

    for (let cursor = fromHeight; cursor <= toHeight; cursor += chunkSpan) {
      const end = cursor + chunkSpan - 1n <= toHeight ? cursor + chunkSpan - 1n : toHeight;
      const heights: bigint[] = [];
      for (let h = cursor; h <= end; h += 1n) {
        heights.push(h);
      }

      // Fast path when zero deposits are watched: headers only (zero receipt/log/trace calls!)
      if (watch.isEmpty()) {
        const headerCalls: JsonRpcBatchCall[] = heights.map((h) => ({
          method: 'eth_getBlockByNumber',
          params: [`0x${h.toString(16)}`, false],
        }));
        const { results } = await this.pool.jsonRpcBatch<RpcBlock | null>(headerCalls, {
          methodClass: 'block',
        });
        for (const r of results) {
          const hdr = r.ok ? parseBlockHeader(r.result) : null;
          allResults.push(hdr !== null ? { header: hdr, candidates: [], sweepFacts: [] } : null);
        }
        continue;
      }

      // Primary path: single batched [eth_getBlockByNumber, eth_getBlockReceipts] round-trip
      if (this.pool.hasAnyProviderWithCapability('blockReceipts')) {
        const calls: JsonRpcBatchCall[] = [];
        for (const h of heights) {
          const hex = `0x${h.toString(16)}`;
          calls.push({ method: 'eth_getBlockByNumber', params: [hex, !this.isEip7708Active(h)] });
          calls.push({ method: 'eth_getBlockReceipts', params: [hex] });
        }

        const { results, providerName } = await this.pool.jsonRpcBatch<
          RpcBlock | readonly RpcReceipt[] | null
        >(calls, { methodClass: 'block', requireCapability: 'blockReceipts' });

        // Detect providers returning `-32601` / not whitelisted for `eth_getBlockReceipts`
        let receiptsUnsupported = false;
        const prefetchedBlocks: (RpcBlock | null)[] = [];
        for (let i = 0; i < heights.length; i += 1) {
          const blkRes = results[i * 2];
          const recRes = results[i * 2 + 1];
          prefetchedBlocks.push(blkRes !== undefined && blkRes.ok ? (blkRes.result as RpcBlock | null) : null);
          if (recRes !== undefined && !recRes.ok && isMethodUnsupportedError(recRes.error)) {
            receiptsUnsupported = true;
          }
        }

        if (receiptsUnsupported) {
          this.pool.markCapabilityUnsupported(providerName, 'blockReceipts');
          const fallbackChunk = await this.fetchChunkWithRangeLogs(heights, prefetchedBlocks, watch);
          allResults.push(...fallbackChunk);
          continue;
        }

        for (let i = 0; i < heights.length; i += 1) {
          const blk = prefetchedBlocks[i] ?? null;
          const recRes = results[i * 2 + 1];
          if (
            blk === null ||
            recRes === undefined ||
            !recRes.ok ||
            !Array.isArray(recRes.result)
          ) {
            allResults.push(null);
            continue;
          }
          const scanned = await this.extractBlockFromReceipts(
            blk,
            recRes.result as readonly RpcReceipt[],
            watch,
          );
          allResults.push(scanned);
        }
        continue;
      }

      // Fallback path when no configured provider supports `eth_getBlockReceipts`
      const fallbackChunk = await this.fetchChunkWithRangeLogs(heights, undefined, watch);
      allResults.push(...fallbackChunk);
    }

    return allResults;
  }

  /** Single-block compatibility wrapper delegating to `fetchWindow`. */
  async scan(header: BlockHeader, watch: WatchSet): Promise<CandidateTransfer[]> {
    const [scanned] = await this.fetchWindow(header.number, header.number, watch);
    return scanned !== null && scanned !== undefined ? [...scanned.candidates] : [];
  }

  /** Single-block compatibility wrapper delegating to `fetchWindow`. */
  async sweepFacts(header: BlockHeader, watch: WatchSet): Promise<SweepFact[]> {
    const [scanned] = await this.fetchWindow(header.number, header.number, watch);
    return scanned !== null && scanned !== undefined ? [...scanned.sweepFacts] : [];
  }
}

const NICKS_PROXY_ADDRESS = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const NICKS_PROXY_RUNTIME =
  '0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3';
const FRESH_PROBE_TARGET = '0x7a6b70617970726f626566726573683030303031';
const DEAD_SENDER = '0x000000000000000000000000000000000000dEaD';
const EIP8037_NEW_ACCOUNT_GAS_THRESHOLD = 180_000;

export interface ChainWatchProbeReport {
  readonly network: string;
  readonly family: string;
  readonly ok: boolean;
  readonly observed: Readonly<Record<string, unknown>>;
  readonly expected: Readonly<Record<string, unknown>>;
  readonly discrepancies: readonly string[];
}

export async function probeEvmChainCapabilities(
  network: string,
  pool: RpcProviderPool,
  registry: RegistryClient,
): Promise<ChainWatchProbeReport> {
  const net = registry.getNetwork(network);
  const expectedCaps = (net?.capabilities ?? {}) as Readonly<Record<string, unknown>>;

  const [{ value: headHex }, { value: nickCodeRaw }] = await Promise.all([
    pool.jsonRpc<string>('eth_blockNumber', [], { methodClass: 'head' }),
    pool.jsonRpc<string>('eth_getCode', [NICKS_PROXY_ADDRESS, 'latest'], { methodClass: 'block' }),
  ]);

  const headHeight = Number.parseInt(headHex, 16);
  const nickCode = nickCodeRaw.toLowerCase();

  let estimateGas: number | undefined;
  for (const params of [
    [{ from: DEAD_SENDER, to: FRESH_PROBE_TARGET, value: '0x1' }],
    [{ to: FRESH_PROBE_TARGET, value: '0x0' }],
  ] as const) {
    try {
      const { value: estHex } = await pool.jsonRpc<string>('eth_estimateGas', params, {
        methodClass: 'block',
      });
      estimateGas = Number.parseInt(estHex, 16);
      break;
    } catch {
      continue;
    }
  }
  if (estimateGas === undefined || estimateGas === 21_000) {
    try {
      const { value: estHex } = await pool.jsonRpc<string>(
        'eth_estimateGas',
        [
          { from: DEAD_SENDER, to: FRESH_PROBE_TARGET, value: '0x1' },
          'latest',
          { [DEAD_SENDER]: { balance: '0xde0b6b3a7640000' } },
        ],
        { methodClass: 'block' },
      );
      estimateGas = Number.parseInt(estHex, 16);
    } catch {
      // State overrides are optional on some RPC endpoints
    }
  }

  const effectiveEstimateGas = estimateGas ?? 21_000;
  const eip8037Rules = effectiveEstimateGas >= EIP8037_NEW_ACCOUNT_GAS_THRESHOLD;
  const nickProxy: 'present' | 'installable' | 'blocked' =
    nickCode === NICKS_PROXY_RUNTIME
      ? 'present'
      : eip8037Rules
        ? 'blocked'
        : 'installable';

  let eip7708HeadLogCount: number;
  try {
    const fromHex = `0x${Math.max(0, headHeight - 2).toString(16)}`;
    const { value: logs } = await pool.jsonRpc<unknown[]>(
      'eth_getLogs',
      [
        {
          address: EIP7708_SYSTEM_ADDRESS,
          topics: [ERC20_TRANSFER_TOPIC],
          fromBlock: fromHex,
          toBlock: headHex,
        },
      ],
      { methodClass: 'block' },
    );
    eip7708HeadLogCount = Array.isArray(logs) ? logs.length : 0;
  } catch {
    eip7708HeadLogCount = 0;
  }

  const expectedNickProxy = expectedCaps['nickProxy'];
  const expectedEip8037 = expectedCaps['eip8037Rules'];
  const expectedEip7708 = expectedCaps['eip7708Logs'];

  let eip7708ActivationConfirmed: boolean | undefined;
  if (typeof expectedEip7708 === 'number' && headHeight >= expectedEip7708) {
    try {
      const beforeHex = `0x${Math.max(0, expectedEip7708 - 1).toString(16)}`;
      const atHex = `0x${expectedEip7708.toString(16)}`;
      const [{ value: beforeLogs }, { value: atLogs }] = await Promise.all([
        pool.jsonRpc<unknown[]>(
          'eth_getLogs',
          [
            {
              address: EIP7708_SYSTEM_ADDRESS,
              topics: [ERC20_TRANSFER_TOPIC],
              fromBlock: beforeHex,
              toBlock: beforeHex,
            },
          ],
          { methodClass: 'block' },
        ),
        pool.jsonRpc<unknown[]>(
          'eth_getLogs',
          [
            {
              address: EIP7708_SYSTEM_ADDRESS,
              topics: [ERC20_TRANSFER_TOPIC],
              fromBlock: atHex,
              toBlock: atHex,
            },
          ],
          { methodClass: 'block' },
        ),
      ]);
      eip7708ActivationConfirmed =
        Array.isArray(beforeLogs) &&
        beforeLogs.length === 0 &&
        Array.isArray(atLogs) &&
        atLogs.length > 0;
    } catch {
      eip7708ActivationConfirmed = undefined;
    }
  }

  const discrepancies: string[] = [];
  if (typeof expectedNickProxy === 'string' && expectedNickProxy !== nickProxy) {
    discrepancies.push(`nickProxy mismatch: registry=${expectedNickProxy}, observed=${nickProxy}`);
  }
  if (typeof expectedEip8037 === 'boolean' && expectedEip8037 !== eip8037Rules) {
    discrepancies.push(
      `eip8037Rules mismatch: registry=${String(expectedEip8037)}, observed=${String(eip8037Rules)} (estimateGas=${String(effectiveEstimateGas)})`,
    );
  }
  if (expectedEip7708 === null && eip7708HeadLogCount > 0) {
    discrepancies.push(
      `eip7708Logs mismatch: registry=null, observed ${String(eip7708HeadLogCount)} system Transfer logs at head`,
    );
  }
  if (eip7708ActivationConfirmed === false) {
    discrepancies.push(
      `eip7708Logs activation block ${String(expectedEip7708)} failed verification`,
    );
  }

  return {
    network,
    family: 'eip155',
    ok: discrepancies.length === 0,
    observed: {
      headHeight,
      nickProxy,
      freshSendEstimateGas: effectiveEstimateGas,
      eip8037Rules,
      eip7708HeadLogCount,
      ...(eip7708ActivationConfirmed !== undefined ? { eip7708ActivationConfirmed } : {}),
    },
    expected: {
      nickProxy: expectedNickProxy ?? null,
      eip8037Rules: expectedEip8037 ?? null,
      eip7708Logs: expectedEip7708 ?? null,
    },
    discrepancies,
  };
}
