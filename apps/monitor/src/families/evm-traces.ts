import type { RpcProviderPool } from '@app/chain';

const MAX_ATTEMPTS = 2;

/** Native coin that a contract sent. */
export interface TracedCredit {
  /** Position in the call tree of the transaction. */
  readonly path: readonly number[];
  readonly from: string | undefined;
  readonly to: string;
  readonly value: bigint;
}

export interface TracedBlock {
  readonly hash: string;
  /** The transactions of the block in order. */
  readonly txHashes: readonly string[];
}

/** Credits by the hash of the transaction. */
export type BlockTrace = ReadonlyMap<string, readonly TracedCredit[]>;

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

/** Nodes list traces in the order of the transactions, and older ones leave out `txHash`. */
function coversTransactions(
  traces: readonly BlockTraceEntry[],
  txHashes: readonly string[],
): boolean {
  return (
    traces.length === txHashes.length &&
    traces.every(
      ({ txHash, result }, i) =>
        result !== undefined && (txHash?.toLowerCase() ?? txHashes[i]) === txHashes[i],
    )
  );
}

function walkTraceFrames(
  frame: CallTraceFrame,
  path: readonly number[],
  ancestorFailed: boolean,
  out: TracedCredit[],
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

export type ReadTrace = (block: TracedBlock) => Promise<BlockTrace>;

/** The blocks read through the returned function wait `waitMs` in total for each trace provider. */
export function traceReader(pool: RpcProviderPool, waitMs: number): ReadTrace {
  let msLeft = waitMs;
  return async (block) => {
    let failure: unknown = new Error('Earlier blocks took all the time there is for traces');
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && msLeft > 0; attempt += 1) {
      const begin = performance.now();
      try {
        return await requestTrace(pool, block, msLeft);
      } catch (err) {
        failure = err;
      } finally {
        msLeft -= performance.now() - begin;
      }
    }
    throw failure;
  };
}

/** Throws unless a node traced every transaction, as a missing one can hide a payment. */
async function requestTrace(
  pool: RpcProviderPool,
  { hash, txHashes }: TracedBlock,
  timeoutMs: number,
): Promise<BlockTrace> {
  const { value: traces } = await pool.jsonRpc<readonly BlockTraceEntry[] | null>(
    'debug_traceBlockByHash',
    [hash, { tracer: 'callTracer' }],
    {
      methodClass: 'trace',
      requireTrace: true,
      timeoutMs,
      isInconclusive: (answer) => answer === null,
    },
    (answer) => answer !== null && coversTransactions(answer, txHashes),
  );
  if (traces === null) throw new Error(`No node has a trace of ${hash}`);
  return new Map(
    traces.map(({ result = {} }, i) => {
      const credits: TracedCredit[] = [];
      walkTraceFrames(result, [], false, credits);
      return [txHashes[i] ?? '', credits];
    }),
  );
}
