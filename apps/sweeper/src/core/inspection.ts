import { withTimeLimit, type StructuredLogger } from '@app/domain';
import type {
  AccountState,
  ItemFailure,
  PreparedItem,
  TransferItem,
  TxAdapter,
} from './adapter.js';
import type { SweepEconomics } from './economics.js';

const INSPECTION_CONCURRENCY = 8;
const LONGEST_LOOK_MS = 10_000;
/** Overall inspection budget per run so slow items never delay ready ones (`SWP-18`). */
const LONGEST_INSPECTION_MS = 15_000;

export interface InspectionResult<P extends PreparedItem> {
  readonly ready: readonly P[];
  readonly failures: readonly ItemFailure[];
  readonly postponed: readonly TransferItem[];
  /** Items not yet started when the overall deadline elapsed; they remain due immediately. */
  readonly unstarted: readonly TransferItem[];
}

export interface InspectBalancesOptions<
  P extends PreparedItem,
  S extends AccountState,
> {
  readonly network: string;
  readonly adapter: Pick<TxAdapter<P, S>, 'simulate'>;
  readonly economics: Pick<SweepEconomics, 'coversCost'>;
  readonly logger: StructuredLogger;
  readonly concurrency?: number;
  readonly perItemTimeoutMs?: number;
  readonly totalTimeoutMs?: number;
}

/**
 * Inspects due balances concurrently with a per-item limit and an overall pass deadline.
 * An item that fails or times out affects only itself; items not yet started when the
 * deadline arrives stay due without being postponed.
 */
export async function inspectBalances<
  P extends PreparedItem,
  S extends AccountState,
>(
  balances: readonly TransferItem[],
  context: S,
  options: InspectBalancesOptions<P, S>,
): Promise<InspectionResult<P>> {
  const {
    network,
    adapter,
    economics,
    logger,
    concurrency = INSPECTION_CONCURRENCY,
    perItemTimeoutMs = LONGEST_LOOK_MS,
    totalTimeoutMs = LONGEST_INSPECTION_MS,
  } = options;

  if (balances.length === 0) {
    return { ready: [], failures: [], postponed: [], unstarted: [] };
  }

  const deadline = performance.now() + totalTimeoutMs;
  const outcomes = new Array<
    | { readonly kind: 'ready'; readonly prepared: P }
    | { readonly kind: 'failed'; readonly failure: ItemFailure }
    | { readonly kind: 'postponed' }
    | { readonly kind: 'unstarted' }
  >(balances.length).fill({ kind: 'unstarted' });

  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return;
      const index = cursor;
      if (index >= balances.length) return;
      cursor += 1;
      const balance = balances[index];
      if (balance === undefined) return;
      const budgetMs = Math.min(perItemTimeoutMs, Math.max(1, remaining));
      outcomes[index] = await inspectOne(balance, context, budgetMs, {
        network,
        adapter,
        economics,
        logger,
      });
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, balances.length) }, () => worker()),
  );

  const ready: P[] = [];
  const failures: ItemFailure[] = [];
  const postponed: TransferItem[] = [];
  const unstarted: TransferItem[] = [];

  for (let i = 0; i < balances.length; i += 1) {
    const balance = balances[i];
    const outcome = outcomes[i];
    if (balance === undefined || outcome === undefined) continue;
    if (outcome.kind === 'ready') ready.push(outcome.prepared);
    else if (outcome.kind === 'failed') failures.push(outcome.failure);
    else if (outcome.kind === 'postponed') postponed.push(balance);
    else unstarted.push(balance);
  }

  return { ready, failures, postponed, unstarted };
}

async function inspectOne<P extends PreparedItem, S extends AccountState>(
  balance: TransferItem,
  context: S,
  budgetMs: number,
  {
    network,
    adapter,
    economics,
    logger,
  }: Pick<InspectBalancesOptions<P, S>, 'network' | 'adapter' | 'economics' | 'logger'>,
): Promise<
  | { readonly kind: 'ready'; readonly prepared: P }
  | { readonly kind: 'failed'; readonly failure: ItemFailure }
  | { readonly kind: 'postponed' }
> {
  try {
    const found = await withTimeLimit(budgetMs, () => adapter.simulate(balance, context));
    if (found.kind === 'failed') {
      return { kind: 'failed', failure: { digest: balance.digest, asset: balance.asset, reason: found.reason } };
    }
    if (found.kind === 'skip') return { kind: 'postponed' };
    if (found.kind === 'unavailable') {
      logger.warn('sweep_not_simulated', {
        network,
        digest: balance.digest.toString('hex'),
        asset: balance.asset,
        error: new Error(found.reason),
      });
      return { kind: 'postponed' };
    }
    const { prepared } = found;
    if (
      prepared.onChainAmount < balance.threshold ||
      !(await economics.coversCost(
        balance.asset,
        prepared.onChainAmount,
        prepared.estimatedCostNative,
      ))
    ) {
      return { kind: 'postponed' };
    }
    return { kind: 'ready', prepared };
  } catch (error) {
    logger.warn('sweep_not_simulated', {
      network,
      digest: balance.digest.toString('hex'),
      asset: balance.asset,
      error,
    });
    return { kind: 'postponed' };
  }
}
