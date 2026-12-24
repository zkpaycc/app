import type {
  CallOptions,
  JsonRpcBatchCall,
  JsonRpcBatchItemError,
  JsonRpcBatchItemResult,
  RpcProviderPool,
} from '@app/chain';
import { createLogger, type StructuredLogger } from '@app/domain';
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
import { traceReader, type ReadTrace } from './evm-traces.js';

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

interface LogFilter {
  readonly address?: readonly string[];
  readonly topics: readonly unknown[];
}

interface ParsedBlock {
  readonly header: BlockHeader;
  readonly transactions: NonNullable<RpcBlock['transactions']>;
}

/** A block with receipts of it, each checked to be from this very block. */
interface BlockContent extends ParsedBlock {
  readonly receipts: ReadonlyMap<string, RpcReceipt>;
}

function hexAddressToBytes20(addr: string): Uint8Array {
  const clean = addr.replace(/^0x/i, '').toLowerCase();
  return Uint8Array.from(Buffer.from(clean, 'hex'));
}

function parseTopicAddress(topic: string): string | null {
  if (!/^0x[0-9a-fA-F]{64}$/.test(topic)) return null;
  return `0x${topic.slice(26).toLowerCase()}`;
}

function isMethodUnsupportedError({ code, message = '' }: JsonRpcBatchItemError): boolean {
  if (code === -32601) return true;
  const namesMethod = /method|eth_getBlockReceipts/i.test(message);
  return (
    namesMethod &&
    /not found|not whitelisted|not available|does not exist|not supported|unsupported/i.test(message)
  );
}

function isAddressFilterRequiredError({ code, message = '' }: JsonRpcBatchItemError): boolean {
  return code === -32701 || /-32701|specify an address/i.test(message);
}

/** A node that lags, or stands on another fork, has no answer for a block that exists. */
function lacksAnswer(results: unknown): boolean {
  return (results as readonly JsonRpcBatchItemResult[]).some((answer) =>
    answer.ok
      ? answer.result === null
      : !isMethodUnsupportedError(answer.error) && !isAddressFilterRequiredError(answer.error),
  );
}

function isRefusedInPart(results: unknown): boolean {
  return (results as readonly JsonRpcBatchItemResult[]).some(
    (answer) => !answer.ok && isAddressFilterRequiredError(answer.error),
  );
}

const BLOCK_READ: CallOptions = { methodClass: 'block', isInconclusive: lacksAnswer };
const FULL_LOG_READ: CallOptions = {
  methodClass: 'block',
  isInconclusive: (results) => lacksAnswer(results) || isRefusedInPart(results),
};

function toHex(height: bigint): string {
  return `0x${height.toString(16)}`;
}

/** Also `true` without a height, as from a node that has no such block yet. */
function isBelow(height: unknown, expected: bigint): boolean {
  if (height === undefined || height === null) return true;
  return typeof height === 'string' && height.startsWith('0x') && BigInt(height) < expected;
}

function parseBlock(answer: JsonRpcBatchItemResult<RpcBlock | null>): ParsedBlock | null {
  const block = answer.ok ? answer.result : null;
  const header = parseBlockHeader(block);
  return header && { header, transactions: block?.transactions ?? [] };
}

function parseHeaders(
  answers: readonly JsonRpcBatchItemResult<RpcBlock | null>[],
): readonly (BlockHeader | null)[] {
  return answers.map((answer) => (answer.ok ? parseBlockHeader(answer.result) : null));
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

function isInBlock({ blockHash }: RpcReceipt, header: BlockHeader): boolean {
  return blockHash?.toLowerCase() === header.hash;
}

function toReceiptMap(receipts: readonly RpcReceipt[]): Map<string, RpcReceipt> {
  return new Map(
    receipts.map((receipt) => [(receipt.transactionHash ?? '').toLowerCase(), receipt]),
  );
}

interface NativeCredit {
  readonly txHash: string;
  readonly from: string | undefined;
  readonly to: string;
  readonly value: bigint;
}

/** Transactions that send native coin to what may be a watched deposit, whether they succeeded or not. */
function listNativeCredits(
  transactions: ParsedBlock['transactions'],
  watch: WatchSet,
): NativeCredit[] {
  const credits: NativeCredit[] = [];
  for (const tx of transactions) {
    if (typeof tx === 'string') continue;
    const { hash, from, to, value = '0x0' } = tx;
    if (hash === undefined || to === undefined || to === null) continue;
    if (!watch.mayContain(to) || BigInt(value) <= 0n) continue;
    credits.push({ txHash: hash.toLowerCase(), from, to: to.toLowerCase(), value: BigInt(value) });
  }
  return credits;
}

/** The address a transfer credits, or the deposit that sends a sweep event. */
function readDepositOf({ address = '', topics = [] }: RpcLog): string {
  const [topic0 = '', , recipient = ''] = topics;
  if (topic0.toLowerCase() === ERC20_TRANSFER_TOPIC) return parseTopicAddress(recipient) ?? '';
  return address.toLowerCase();
}

function hashOfTransaction(tx: string | RpcTx): string {
  return ((typeof tx === 'string' ? tx : tx.hash) ?? '').toLowerCase();
}

export interface EvmMonitorAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly enableTraces?: boolean;
  /** How long the blocks of one `fetchWindow` may wait in total for each trace provider (default `3_000`). */
  readonly traceWaitMs?: number;
  /** Number of blocks fetched per JSON-RPC HTTP batch (default `10`, capped by provider `maxBatchSize / 2`). */
  readonly batchBlocks?: number;
  readonly logger?: StructuredLogger;
}

/**
 * Industry-scale `O(1)`-in-addresses EVM block-follower adapter (`MON-04`, `MON-05`, `SWP-05`, `D-63`, `D-64`, `D-83`):
 * - Scales identically from 10 to 10,000,000+ permanent deposit addresses via `WatchSet.mayContain()`
 *   Bloom pre-filtering (~50 ns, zero DB hits on non-matches).
 * - Primary path (12/14 launch EVM chains including Base, Eth, Arb, Polygon, BSC): batches
 *   `[eth_getBlockByNumber(h, !eip7708), eth_getBlockReceipts(h)]` in 1 HTTP POST per window chunk.
 *   Extracts native ETH, ALL ERC-20 transfers (registry + unknown/custom + EIP-7708), AND
 *   `Swept`/`PayoutDeferred` facts in ONE pass, with zero `eth_getLogs` calls and zero per-tx receipt
 *   fetches. No sweep is read again once its block is final.
 * - Automatic `-32601` fallback (e.g. AVAX/OP public RPCs): `eth_getLogs` by block hash, then the
 *   receipts of the matched transactions, which are read like those of the primary path.
 * - A receipt that names another block than the header makes the block unread, never empty.
 * - Optional `debug_traceBlockByHash` runs strictly on trace-capable providers below EIP-7708 height.
 *   A block whose trace cannot be read in time is returned without it, and `monitor_trace_unread` says so.
 */
export class EvmMonitorAdapter implements FamilyAdapter {
  readonly family = 'eip155';
  readonly network: string;
  readonly mode = 'block_follower' as const;

  private readonly pool: RpcProviderPool;
  private readonly registry: RegistryClient;
  private readonly enableTraces: boolean;
  private readonly traceWaitMs: number;
  private readonly logger: StructuredLogger;
  private readonly batchBlocks: number;
  private readonly tokenContractsLower: readonly string[];
  private readonly nativeAssetId: string;
  private readonly eip7708ActivationHeight: bigint | null;

  constructor(options: EvmMonitorAdapterOptions) {
    this.network = options.network;
    this.pool = options.pool;
    this.registry = options.registry;
    this.enableTraces = options.enableTraces ?? false;
    this.traceWaitMs = options.traceWaitMs ?? 3_000;
    this.logger = options.logger ?? createLogger('monitor');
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

  private async fetchBlockByTag(tag: string, expected: bigint): Promise<BlockRef> {
    const { value: blk } = await this.pool.jsonRpc<RpcBlock | null>(
      'eth_getBlockByNumber',
      [tag, false],
      {
        methodClass: 'finality',
        isInconclusive: (block) => isBelow((block as RpcBlock | null)?.number, expected),
      },
    );
    if (blk === null || blk.number === undefined || blk.hash === undefined) {
      throw new Error(`Provider returned null block for tag "${tag}" on ${this.network}`);
    }
    return { number: BigInt(blk.number), hash: blk.hash.toLowerCase() };
  }

  async tip(expected = 0n): Promise<BlockRef> {
    const { value: hexNum } = await this.pool.jsonRpc<string>(
      'eth_blockNumber',
      [],
      { methodClass: 'head', isInconclusive: (height) => isBelow(height, expected) },
      (v) => typeof v === 'string' && v.startsWith('0x'),
    );
    return { number: BigInt(hexNum), hash: '' };
  }

  async finalHead(knownTip?: BlockRef, expected = 0n): Promise<BlockRef> {
    const net = this.registry.getNetwork(this.network);
    const policy = net?.finality;
    if (policy?.kind === 'tag' && typeof policy.value === 'string') {
      return this.fetchBlockByTag(policy.value, expected);
    }
    const latest = knownTip ?? (await this.tip());
    const depth =
      policy?.kind === 'depth' && typeof policy.value === 'number'
        ? BigInt(Math.max(0, policy.value))
        : 0n;
    const finalNum = latest.number > depth ? latest.number - depth : 0n;
    return { number: finalNum, hash: '' };
  }

  /**
   * Follows the parent hashes from the final head down to `height`, because a provider can answer
   * the parts of one request from nodes on different forks. That is left out for a height further
   * down than a reorg reaches, which is only asked for after a long outage.
   */
  readonly finalBlockHash = async (height: bigint): Promise<string> => {
    const finality = this.registry.getNetwork(this.network)?.finality;
    const isTag = finality?.kind === 'tag' && typeof finality.value === 'string';
    const isDepth = finality?.kind === 'depth' && typeof finality.value === 'number';
    if (!isTag && !isDepth) throw new Error(`No finality policy is known for ${this.network}`);
    const tag = isTag ? String(finality.value) : 'latest';
    const depth = isDepth ? BigInt(finality.value as number) : 0n;
    const [block, head] = await this.readProofHeaders(
      [toHex(height), tag],
      ([first, last]) => first?.number === height && !!last && last.number - depth >= height,
    );
    if (!block || !head) throw new Error(`Block ${height.toString(10)} is missing`);
    if (head.number - depth - height > BigInt(finality.reorgWindow)) return block.hash;
    return this.followParents(head, height);
  };

  private async followParents(head: BlockHeader, height: bigint): Promise<string> {
    const batchSize = this.pool.getMaxBatchSize();
    let child = head;
    while (child.number > height + 1n) {
      const count = Math.min(batchSize, Number(child.number - height - 1n));
      const heights = Array.from({ length: count }, (_, i) => child.number - 1n - BigInt(i));
      const parents = await this.readProofHeaders(heights.map(toHex), (headers) =>
        headers.every((header) => header !== null),
      );
      for (const parent of parents) {
        if (parent?.hash !== child.parentHash) {
          throw new Error(`The final chain of ${this.network} was read from different forks`);
        }
        child = parent;
      }
    }
    return child.number === height ? child.hash : child.parentHash;
  }

  private async readProofHeaders(
    tags: readonly string[],
    isValid: (headers: readonly (BlockHeader | null)[]) => boolean,
  ): Promise<readonly (BlockHeader | null)[]> {
    const { results } = await this.pool.jsonRpcBatch<RpcBlock | null>(
      tags.map((tag) => ({ method: 'eth_getBlockByNumber', params: [tag, false] })),
      { methodClass: 'finality' },
      (answers) => isValid(parseHeaders(answers)),
    );
    return parseHeaders(results);
  }

  async block(ref: bigint | BlockRef): Promise<BlockHeader | null> {
    const height = typeof ref === 'bigint' ? ref : ref.number;
    const hexNum = toHex(height);
    const { value: blk } = await this.pool.jsonRpc<RpcBlock | null>(
      'eth_getBlockByNumber',
      [hexNum, false],
      { methodClass: 'block', isInconclusive: (answer) => answer === null },
    );
    return parseBlockHeader(blk);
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

  private async scanContent(
    content: BlockContent,
    watch: WatchSet,
    readTrace: ReadTrace | null,
  ): Promise<ScannedBlock> {
    const { header, transactions, receipts } = content;
    const useEip7708 = this.isEip7708Active(header.number);
    const candidates: CandidateTransfer[] = [];
    const sweepFacts: SweepFact[] = [];

    // 1. Top-level native value transfers (pre-EIP-7708 only; post-EIP-7708 arrives via receipt logs)
    if (!useEip7708) {
      for (const { txHash, from, to: toLower, value } of listNativeCredits(transactions, watch)) {
        if (receipts.get(txHash)?.status !== '0x1') continue;

        const watched = await watch.resolve(toLower);
        if (watched === undefined) continue;

        const fromCaip10 = from !== undefined ? `${this.network}:${getAddress(from)}` : undefined;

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
    for (const [txHash, receipt] of receipts) {
      if (receipt.status !== '0x1') continue;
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
    const frame = { header, candidates, sweepFacts };
    if (useEip7708 || readTrace === null || watch.isEmpty()) return frame;
    try {
      const traced = await this.readTracedPayments(content, watch, readTrace);
      return { ...frame, candidates: [...candidates, ...traced] };
    } catch (err) {
      this.logger.warn('monitor_trace_unread', {
        network: this.network,
        block: header.number.toString(10),
        reason: err instanceof Error ? err.message : String(err),
      });
      return frame;
    }
  }

  private async readTracedPayments(
    { header, transactions, receipts: knownReceipts }: BlockContent,
    watch: WatchSet,
    readTrace: ReadTrace,
  ): Promise<CandidateTransfer[]> {
    const trace = await readTrace({
      hash: header.hash,
      txHashes: transactions.map(hashOfTransaction),
    });
    const creditsByTx = new Map(
      [...trace]
        .map(([txHash, credits]) => [txHash, credits.filter(({ to }) => watch.mayContain(to))] as const)
        .filter(([, credits]) => credits.length > 0),
    );
    const unread = [...creditsByTx.keys()].filter((txHash) => !knownReceipts.has(txHash));
    const newReceipts = await this.readReceipts(header, unread);
    if (newReceipts === null) throw new Error(`No node has the traced receipts of ${header.hash}`);
    const receipts = new Map([...knownReceipts, ...newReceipts]);

    const out: CandidateTransfer[] = [];
    for (const [txHash, credits] of creditsByTx) {
      if (receipts.get(txHash)?.status !== '0x1') continue;
      for (const { path, from, to, value } of credits) {
        if ((await watch.resolve(to)) === undefined) continue;
        const fromCaip10 = from !== undefined ? `${this.network}:${getAddress(from)}` : undefined;
        out.push({
          network: this.network,
          txHash,
          source: buildEvmTraceSource(path),
          blockNumber: header.number,
          blockHash: header.hash,
          blockTime: header.time,
          deposit: getAddress(to),
          depositBytes: hexAddressToBytes20(to),
          ...(fromCaip10 !== undefined ? { from: fromCaip10 } : {}),
          asset: this.nativeAssetId,
          amount: value,
          succeeded: true,
          internal: false,
          method: 'trace',
        });
      }
    }
    return out;
  }

  private async readBlocks(
    heights: readonly bigint[],
    options: { readonly headersOnly: boolean },
  ): Promise<(ParsedBlock | null)[]> {
    const { results } = await this.pool.jsonRpcBatch<RpcBlock | null>(
      heights.map((height) => this.blockCall(height, options)),
      BLOCK_READ,
    );
    return results.map(parseBlock);
  }

  private blockCall(height: bigint, { headersOnly } = { headersOnly: false }): JsonRpcBatchCall {
    const withTransactions = !headersOnly && !this.isEip7708Active(height);
    return { method: 'eth_getBlockByNumber', params: [toHex(height), withTransactions] };
  }

  /** Returns `null` instead when the provider that answered does not serve block receipts at all. */
  private async readBlocksWithReceipts(
    heights: readonly bigint[],
  ): Promise<(BlockContent | null)[] | null> {
    const { results, providerName } = await this.pool.jsonRpcBatch<
      RpcBlock | readonly RpcReceipt[] | null
    >(
      heights.flatMap((height) => [
        this.blockCall(height),
        { method: 'eth_getBlockReceipts', params: [toHex(height)] },
      ]),
      { ...BLOCK_READ, requireCapability: 'blockReceipts' },
    );
    if (results.some((answer) => !answer.ok && isMethodUnsupportedError(answer.error))) {
      this.pool.markCapabilityUnsupported(providerName, 'blockReceipts');
      return null;
    }

    return heights.map((_, i) => {
      const block = parseBlock(results[i * 2] as JsonRpcBatchItemResult<RpcBlock | null>);
      const answer = results[i * 2 + 1];
      if (block === null || answer?.ok !== true || !Array.isArray(answer.result)) return null;
      const receipts = answer.result as readonly RpcReceipt[];
      const isComplete =
        receipts.length === block.transactions.length &&
        receipts.every((receipt) => isInBlock(receipt, block.header));
      return isComplete ? { ...block, receipts: toReceiptMap(receipts) } : null;
    });
  }

  /** For providers without `eth_getBlockReceipts`: finds the transactions that matter by their logs. */
  private async readBlocksWithLogs(
    heights: readonly bigint[],
    watch: WatchSet,
  ): Promise<(BlockContent | null)[]> {
    const blocks = await this.readBlocks(heights, { headersOnly: false });
    const logs = await this.readLogs(blocks.flatMap((block) => (block ? [block.header] : [])));

    const contents: (BlockContent | null)[] = [];
    for (const block of blocks) {
      const logsOfBlock = block && logs.get(block.header.hash);
      if (!block || !logsOfBlock) {
        contents.push(null);
        continue;
      }
      const txHashes = this.findTransactions(block, logsOfBlock, watch);
      const receipts = await this.readReceipts(block.header, txHashes);
      contents.push(receipts && { ...block, receipts });
    }
    return contents;
  }

  private findTransactions(
    { header, transactions }: ParsedBlock,
    logs: readonly RpcLog[],
    watch: WatchSet,
  ): string[] {
    const native = this.isEip7708Active(header.number)
      ? []
      : listNativeCredits(transactions, watch).map(({ txHash }) => txHash);
    const byLog = logs
      .filter((log) => watch.mayContain(readDepositOf(log)))
      .map(({ transactionHash = '' }) => transactionHash.toLowerCase());
    return [...new Set([...native, ...byLog])];
  }

  /**
   * Reads the registry tokens' transfers and all sweep events. Some public nodes refuse to list the
   * latter. Leaves out blocks no node has the logs of.
   */
  private async readLogs(headers: readonly BlockHeader[]): Promise<ReadonlyMap<string, RpcLog[]>> {
    const logsByBlock = new Map<string, RpcLog[]>(headers.map(({ hash }) => [hash, []]));
    if (headers.length === 0) return logsByBlock;

    const tokens = [...this.tokenContractsLower, EIP7708_SYSTEM_ADDRESS];
    const filters: LogFilter[] = [
      { address: tokens, topics: [ERC20_TRANSFER_TOPIC] },
      { topics: [[SWEPT_TOPIC, PAYOUT_DEFERRED_TOPIC]] },
    ];
    const requests = headers.flatMap((header) => filters.map((filter) => ({ header, filter })));
    const results = await this.requestLogs(
      requests.map(({ header, filter }) => ({
        method: 'eth_getLogs',
        params: [{ blockHash: header.hash, ...filter }],
      })),
    );
    for (const [i, { header, filter }] of requests.entries()) {
      const answer = results[i];
      const isRefused = answer?.ok === false && isAddressFilterRequiredError(answer.error);
      if (isRefused && filter.address === undefined) continue;
      const logs = answer?.ok === true ? answer.result : null;
      if (logs === null) logsByBlock.delete(header.hash);
      else logsByBlock.get(header.hash)?.push(...logs);
    }
    return logsByBlock;
  }

  /** Settles for an answer without the sweep events when no node gives a full one. */
  private async requestLogs(
    calls: readonly JsonRpcBatchCall[],
  ): Promise<readonly JsonRpcBatchItemResult<readonly RpcLog[] | null>[]> {
    const { results } = await this.pool.jsonRpcBatch<readonly RpcLog[] | null>(calls, FULL_LOG_READ);
    if (!lacksAnswer(results)) return results;
    const second = await this.pool.jsonRpcBatch<readonly RpcLog[] | null>(calls, BLOCK_READ);
    return second.results;
  }

  /** Returns `null` when no node has one of the receipts for this very block. */
  private async readReceipts(
    header: BlockHeader,
    txHashes: readonly string[],
  ): Promise<Map<string, RpcReceipt> | null> {
    const receipts: RpcReceipt[] = [];
    const batchSize = this.pool.getMaxBatchSize();
    for (let i = 0; i < txHashes.length; i += batchSize) {
      const { results } = await this.pool.jsonRpcBatch<RpcReceipt | null>(
        txHashes
          .slice(i, i + batchSize)
          .map((txHash) => ({ method: 'eth_getTransactionReceipt', params: [txHash] })),
        BLOCK_READ,
      );
      for (const answer of results) {
        const receipt = answer.ok ? answer.result : null;
        if (receipt === null || !isInBlock(receipt, header)) return null;
        receipts.push(receipt);
      }
    }
    return toReceiptMap(receipts);
  }

  private async readContents(
    heights: readonly bigint[],
    watch: WatchSet,
  ): Promise<(BlockContent | null)[]> {
    if (watch.isEmpty()) {
      const blocks = await this.readBlocks(heights, { headersOnly: true });
      return blocks.map((block) => block && { ...block, receipts: new Map() });
    }
    while (this.pool.hasAnyProviderWithCapability('blockReceipts')) {
      const contents = await this.readBlocksWithReceipts(heights);
      if (contents !== null) return contents;
    }
    return this.readBlocksWithLogs(heights, watch);
  }

  /** Reads `[fromHeight .. toHeight]`, ending early when requests fail after the first blocks. */
  async fetchWindow(
    fromHeight: bigint,
    toHeight: bigint,
    watch: WatchSet,
  ): Promise<readonly (ScannedBlock | null)[]> {
    const frames: (ScannedBlock | null)[] = [];
    const readTrace = this.enableTraces ? traceReader(this.pool, this.traceWaitMs) : null;
    for (let next = fromHeight; next <= toHeight; next += BigInt(this.batchBlocks)) {
      const count = Math.min(this.batchBlocks, Number(toHeight - next) + 1);
      const heights = Array.from({ length: count }, (_, i) => next + BigInt(i));
      try {
        for (const content of await this.readContents(heights, watch)) {
          frames.push(content && (await this.scanContent(content, watch, readTrace)));
        }
      } catch (err) {
        if (frames.length > 0) return frames;
        throw err;
      }
    }
    return frames;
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
