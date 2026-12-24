import type { RpcProviderPool } from '@app/chain';

/** Traces are heavy, and a block is stored without them when they take longer. */
const TRACE_TIMEOUT_MS = 3_000;
const VALUE_CALLS = new Set(['CALL', 'CREATE', 'CREATE2', 'SELFDESTRUCT']);

/** Native coin that a contract sent. */
export interface TracedCredit {
  readonly txHash: string;
  /** Position in the call tree of the transaction. */
  readonly path: readonly number[];
  readonly from: string | undefined;
  readonly to: string;
  readonly value: bigint;
}

interface CallFrame {
  readonly type?: string;
  readonly from?: string;
  readonly to?: string;
  readonly value?: string;
  readonly error?: string;
  readonly calls?: readonly CallFrame[];
}

interface TransactionTrace {
  readonly txHash?: string;
  readonly result?: CallFrame;
}

/** Throws unless a node traced every transaction, as a missing one can hide a payment. */
export async function readTracedCredits(
  pool: RpcProviderPool,
  blockHash: string,
  txHashes: readonly string[],
): Promise<TracedCredit[]> {
  const { value: traces } = await pool.jsonRpc<readonly TransactionTrace[] | null>(
    'debug_traceBlockByHash',
    [blockHash, { tracer: 'callTracer' }],
    {
      methodClass: 'trace',
      requireTrace: true,
      timeoutMs: TRACE_TIMEOUT_MS,
      isInconclusive: (answer) => answer === null,
    },
    (answer) => answer !== null && coversTransactions(answer, txHashes),
  );
  if (traces === null) throw new Error(`No node has a trace of ${blockHash}`);
  return traces.flatMap(({ result }, i) => {
    const txHash = txHashes[i];
    return result === undefined || txHash === undefined ? [] : [...walk(result, txHash, [])];
  });
}

/** Nodes list traces in the order of the transactions, and older ones leave out `txHash`. */
function coversTransactions(
  traces: readonly TransactionTrace[],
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

function* walk(
  { type = '', from, to, value = '0x', error, calls = [] }: CallFrame,
  txHash: string,
  path: readonly number[],
): Generator<TracedCredit> {
  if (error) return;
  const isInternal = path.length > 0;
  if (isInternal && to !== undefined && value !== '0x' && VALUE_CALLS.has(type.toUpperCase())) {
    const amount = BigInt(value);
    if (amount > 0n) yield { txHash, path, from, to: to.toLowerCase(), value: amount };
  }
  for (const [i, call] of calls.entries()) yield* walk(call, txHash, [...path, i]);
}
