import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { RpcProviderPool } from '@app/chain';
import { encodeAbiParameters, pad, parseAbiItem, toEventSelector, toHex, type Hex } from 'viem';
import {
  toHeader,
  type DenseBlock,
  type DenseChain,
  type DenseNodeState,
  type DenseTransaction,
} from './dense-chain.js';

const TRANSFER_TOPIC = toEventSelector(
  parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)'),
);
const SWEPT_TOPIC = toEventSelector(
  parseAbiItem(
    'event Swept(address indexed asset, address indexed destination, uint256 amount, uint256 fee, bool feeToTreasury)',
  ),
);
const PAYER = `0x${'12'.repeat(20)}` as const;
const STRANGER = `0x${'56'.repeat(20)}` as const;
const FINAL_TAG = 'safe';

export interface EvmRequest {
  /** The name of the provider that was asked. */
  readonly provider: string;
  readonly method: string;
  /** The block tag, block hash or transaction hash asked for. */
  readonly subject: string;
  /** Asks for a block without its transactions. */
  readonly isHeader: boolean;
}

interface RpcCall {
  readonly id: number;
  readonly method: string;
  readonly params: readonly unknown[];
}

interface EvmLog {
  readonly address: string;
  readonly topics: readonly Hex[];
  readonly data: Hex;
}

type Filter = {
  readonly blockHash: string;
  readonly address?: readonly string[];
  readonly topics: readonly [Hex | readonly Hex[]];
};

/** JSON-RPC providers serving the blocks of a `DenseChain`, with switches for how they fall short. */
export class EvmNode {
  servesBlockReceipts = true;
  /** Providers offer `debug_traceBlockByHash`. */
  servesTraces = false;
  /** Traces leave out the last transaction of a block. */
  shortensTraces = false;
  /** Requests this returns `true` for get HTTP 503. */
  fails: (request: EvmRequest) => boolean = () => false;
  /** Requests this returns `true` for get no answer until the pool gives them up. */
  hangs: (request: EvmRequest) => boolean = () => false;
  /** Requests this returns `true` for get HTTP 429. */
  throttles: (request: EvmRequest) => boolean = () => false;
  /** Requests this returns `true` for are answered like ones for a block the node does not have. */
  misses: (request: EvmRequest) => boolean = () => false;
  /** Sent instead of `null` where nodes answer with an error. */
  unknownBlockMessage = 'unknown block';
  /** Requests this returns `true` for are refused when they ask for logs without naming an address. */
  refusesOpenLogFilters: (request: EvmRequest) => boolean = () => false;
  /** Requests this returns a state for are answered by a node that stands there. */
  answersFrom: (request: EvmRequest) => DenseNodeState | undefined = () => undefined;
  readonly requests: EvmRequest[] = [];

  constructor(private readonly chain: DenseChain) {}

  pool(providers: readonly string[] = ['node'], breakerOpenDurationMs = 0): RpcProviderPool {
    return new RpcProviderPool({
      network: this.chain.network,
      jitterMs: 0,
      breakerOpenDurationMs,
      providers: providers.map((name) => ({
        name,
        url: `https://${name}.example.com`,
        capabilities: { trace: this.servesTraces, archive: false, maxLogRange: 1_000, maxOrList: 100 },
      })),
      fetchFn: (input, init) => {
        const provider = new URL(input as string).hostname.split('.')[0] ?? '';
        const body = JSON.parse(init?.body as string) as RpcCall | RpcCall[];
        return this.respond(provider, body, init?.signal);
      },
    });
  }

  private async respond(
    provider: string,
    body: RpcCall | readonly RpcCall[],
    signal: AbortSignal | null | undefined,
  ): Promise<Response> {
    const calls = 'method' in body ? [body] : body;
    const requests = calls.map((call) => toRequest(provider, call));
    this.requests.push(...requests);
    await setImmediate();
    if (signal && requests.some((request) => this.hangs(request))) {
      await once(signal, 'abort');
      signal.throwIfAborted();
    }
    if (requests.some((request) => this.fails(request))) return new Response('', { status: 503 });
    if (requests.some((request) => this.throttles(request))) {
      return new Response('', { status: 429 });
    }
    const answers = calls.map((call, i) => ({
      jsonrpc: '2.0',
      id: call.id,
      ...this.answer(call, requests[i] as EvmRequest),
    }));
    return Response.json('method' in body ? answers[0] : answers);
  }

  private answer({ method, params }: RpcCall, request: EvmRequest): object {
    const state = this.answersFrom(request) ?? this.chain.snapshot();
    const misses = this.misses(request);
    const height = toHeight(request.subject, state);
    const block = misses ? undefined : state.blocks.get(height);
    switch (method) {
      case 'eth_blockNumber':
        return { result: toHex(state.tip) };
      case 'eth_getBlockByNumber':
        return { result: block === undefined ? null : this.toRpcBlock(height, block) };
      case 'eth_getBlockReceipts':
        if (!this.servesBlockReceipts) {
          return { error: { code: -32601, message: 'the method eth_getBlockReceipts does not exist' } };
        }
        return block === undefined ? this.unknownBlock() : { result: this.toReceipts(height, block) };
      case 'eth_getLogs': {
        const { address, topics } = params[0] as Filter;
        if (address === undefined && this.refusesOpenLogFilters(request)) {
          return { error: { code: -32701, message: 'Please specify an address in your request' } };
        }
        const holder = [...state.blocks].find(([, { hash }]) => hash === request.subject);
        if (misses || holder === undefined) return this.unknownBlock();
        const logs = this.toReceipts(...holder).flatMap((receipt) => receipt.logs);
        return {
          result: logs.filter(
            (log) =>
              (address?.includes(log.address) ?? true) &&
              topics[0].includes(log.topics[0] as Hex),
          ),
        };
      }
      case 'debug_traceBlockByHash': {
        const traced = [...state.blocks.values()].find(({ hash }) => hash === request.subject);
        if (misses || traced === undefined) return { result: null };
        const count = traced.transactions.length - (this.shortensTraces ? 1 : 0);
        return { result: traced.transactions.slice(0, count).map((tx) => this.toTrace(tx)) };
      }
      case 'eth_getTransactionReceipt': {
        const receipts = [...state.blocks].flatMap((entry) => this.toReceipts(...entry));
        const found = receipts.find((receipt) => receipt.transactionHash === request.subject);
        return { result: misses ? null : (found ?? null) };
      }
      default:
        return { error: { code: -32601, message: 'the method does not exist' } };
    }
  }

  private unknownBlock(): object {
    return { error: { code: -32000, message: this.unknownBlockMessage } };
  }

  private toRpcBlock(height: number, block: DenseBlock): object {
    const { hash, parentHash, time } = toHeader(height, block);
    return {
      number: toHex(height),
      hash,
      parentHash,
      timestamp: toHex(time.getTime() / 1_000),
      transactions: block.transactions.map((tx) => ({
        hash: tx.hash,
        from: PAYER,
        to: tx.paidNative === undefined ? this.token() : this.depositOf(tx),
        value: toHex(tx.paidNative ?? 0n),
      })),
    };
  }

  /** `logIndex` counts through the block, as nodes report it. */
  private toReceipts(height: number, block: DenseBlock): {
    readonly transactionHash: string;
    readonly logs: readonly EvmLog[];
  }[] {
    let logIndex = 0;
    return block.transactions.map((tx) => ({
      transactionHash: tx.hash,
      blockHash: block.hash,
      blockNumber: toHex(height),
      from: PAYER,
      status: tx.failed === true ? '0x0' : '0x1',
      logs: (tx.failed === true ? [] : this.toLogs(tx)).map((log) => ({
        ...log,
        transactionHash: tx.hash,
        blockHash: block.hash,
        logIndex: toHex(logIndex++),
      })),
    }));
  }

  /** Every token payment comes after a transfer to somebody else in the same transaction. */
  private toLogs(tx: DenseTransaction): EvmLog[] {
    const { paid, swept } = tx;
    const deposit = this.depositOf(tx);
    const transfer = (to: Hex, amount: bigint): EvmLog => ({
      address: this.token(),
      topics: [TRANSFER_TOPIC, pad(PAYER), pad(to)],
      data: pad(toHex(amount)),
    });
    return [
      ...(paid !== undefined ? [transfer(STRANGER, 7n), transfer(deposit, paid)] : []),
      ...(swept !== undefined
        ? [
            {
              address: deposit,
              topics: [SWEPT_TOPIC, pad(this.token()), pad(STRANGER)],
              data: encodeAbiParameters(
                [{ type: 'uint256' }, { type: 'uint256' }, { type: 'bool' }],
                [swept, 0n, false],
              ),
            },
          ]
        : []),
    ];
  }

  private toTrace(tx: DenseTransaction): object {
    const forwarded = {
      type: 'CALL',
      from: STRANGER,
      to: this.depositOf(tx),
      value: toHex(tx.paidInternally ?? 0n),
    };
    return {
      txHash: tx.hash,
      result: { type: 'CALL', from: PAYER, to: STRANGER, value: '0x0', calls: [forwarded] },
    };
  }

  private depositOf({ watched = this.chain.watched }: DenseTransaction): Hex {
    return watched.deposit as Hex;
  }

  private token(): Hex {
    return this.chain.watched.asset.split('erc20:')[1] as Hex;
  }
}

function toRequest(provider: string, { method, params }: RpcCall): EvmRequest {
  const [first, withTransactions] = params;
  const subject =
    method === 'eth_getLogs' ? (first as Filter).blockHash : ((first as string | undefined) ?? '');
  return { provider, method, subject, isHeader: withTransactions === false };
}

function toHeight(tag: string, { final }: DenseNodeState): number {
  return tag === FINAL_TAG ? final : Number(tag);
}
