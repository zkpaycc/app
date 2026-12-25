import { resultOf, type BatchAnswers, type RpcProviderPool } from '@app/chain';
import {
  buildEvmTraceSource,
  type BlockHeader,
  type BlockId,
  type BlockTracer,
  type PaymentLookup,
  type ScannedBlock,
} from './adapter.js';
import { toCandidates, type EvmCredit } from './evm-credits.js';
import type { EvmNetwork } from './evm-network.js';
import { toHeader, type RpcBlock } from './evm-rpc.js';

const VALUE_CALLS = new Set(['CALL', 'CREATE', 'CREATE2', 'SELFDESTRUCT']);

interface TracedValue {
  /** Position in the call tree of the transaction. */
  readonly path: readonly number[];
  readonly from: string;
  readonly to: string;
  readonly amount: bigint;
}

interface CallFrame {
  readonly type: string;
  readonly from: string;
  readonly to?: string;
  readonly value?: string;
  readonly error?: string;
  readonly calls?: readonly CallFrame[];
}

interface TransactionTrace {
  readonly txHash?: string;
  readonly result?: CallFrame;
}

interface TracedTransaction {
  readonly txHash: string;
  readonly call: CallFrame;
}

interface TracedBlock {
  readonly header: BlockHeader;
  readonly transactions: readonly TracedTransaction[];
}

/** Finds native coin that contracts sent, on chains whose logs do not show it. */
export class EvmTracer implements BlockTracer {
  constructor(
    private readonly network: EvmNetwork,
    private readonly pool: RpcProviderPool,
  ) {}

  async traceBlock(block: BlockId, payments: PaymentLookup): Promise<ScannedBlock> {
    const { header, transactions } = await this.readTrace(block);
    const credits = transactions.flatMap(({ txHash, call }): EvmCredit[] =>
      [...listValues(call)].map(({ path, ...value }) => ({
        ...value,
        txHash,
        source: buildEvmTraceSource(path),
        asset: this.network.nativeAsset,
        method: 'trace',
      })),
    );
    const watched = await payments.byAddress(credits.map(({ to }) => to));
    return { header, candidates: toCandidates(this.network.id, credits, watched), sweepFacts: [] };
  }

  private async readTrace({ number, hash }: BlockId): Promise<TracedBlock> {
    const traced = await this.pool.jsonRpcBatch(
      [
        { method: 'eth_getBlockByHash', params: [hash, false] },
        { method: 'debug_traceBlockByHash', params: [hash, { tracer: 'callTracer' }] },
      ],
      {
        methodClass: 'trace',
        isSuitable: ({ capabilities }) => capabilities.trace,
        isInconclusive: (found) => found === null,
      },
      toTracedBlock,
    );
    if (traced === null) {
      throw new Error(`No node of ${this.network.id} has a trace of block ${number.toString(10)}`);
    }
    return traced;
  }
}

/**
 * Returns nothing when the node does not have the block yet. Refuses a trace without some of the
 * transactions, as a missing one can hide a payment.
 */
function toTracedBlock([blockAnswer, tracesAnswer]: BatchAnswers<
  [RpcBlock | null, readonly TransactionTrace[] | null]
>): TracedBlock | null {
  const block = resultOf(blockAnswer);
  const traces = block && resultOf(tracesAnswer);
  if (block === null || traces === null) return null;
  return {
    header: toHeader(block),
    transactions: block.transactions.map((tx, index) => {
      const txHash = (typeof tx === 'string' ? tx : tx.hash).toLowerCase();
      return { txHash, call: readCall(txHash, traces[index]) };
    }),
  };
}

/** Nodes list traces in the order of the transactions, and older ones leave out `txHash`. */
function readCall(txHash: string, trace: TransactionTrace | undefined): CallFrame {
  const isOfAnother = (trace?.txHash?.toLowerCase() ?? txHash) !== txHash;
  if (trace?.result === undefined || isOfAnother) throw new Error(`${txHash} has no trace`);
  return trace.result;
}

/** Leaves out the call of the transaction itself, whose value the block shows. */
function* listValues(call: CallFrame, path: readonly number[] = []): Generator<TracedValue> {
  const { type, from, to, value = '0x0', error, calls = [] } = call;
  if (error !== undefined) return;
  const amount = VALUE_CALLS.has(type.toUpperCase()) ? BigInt(value) : 0n;
  if (path.length > 0 && to !== undefined && amount > 0n) {
    yield { path, from, to: to.toLowerCase(), amount };
  }
  for (const [index, inner] of calls.entries()) yield* listValues(inner, [...path, index]);
}
