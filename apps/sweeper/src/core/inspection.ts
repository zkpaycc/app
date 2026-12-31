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
const LONGEST_INSPECTION_MS = 15_000;

/** A balance that was not looked at in time is in no list. It stays due. */
export interface InspectionResult<P extends PreparedItem> {
  readonly ready: readonly P[];
  readonly failures: readonly ItemFailure[];
  readonly postponed: readonly TransferItem[];
}

export interface InspectBalancesOptions<
  P extends PreparedItem,
  S extends AccountState,
> {
  readonly network: string;
  readonly adapter: Pick<TxAdapter<P, S>, 'simulate'>;
  readonly economics: Pick<SweepEconomics, 'coversCost'>;
  readonly logger: StructuredLogger;
}

type Inspected<P extends PreparedItem> =
  | { readonly kind: 'ready'; readonly prepared: P }
  | { readonly kind: 'failed'; readonly failure: ItemFailure }
  | { readonly kind: 'postponed' };

export async function inspectBalances<
  P extends PreparedItem,
  S extends AccountState,
>(
  balances: readonly TransferItem[],
  context: S,
  options: InspectBalancesOptions<P, S>,
): Promise<InspectionResult<P>> {
  if (balances.length === 0) return { ready: [], failures: [], postponed: [] };

  const deadline = performance.now() + LONGEST_INSPECTION_MS;
  const outcomes = new Array<Inspected<P> | undefined>(balances.length);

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
      const budgetMs = Math.min(LONGEST_LOOK_MS, Math.max(1, remaining));
      outcomes[index] = await inspectOne(balance, context, budgetMs, options);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(INSPECTION_CONCURRENCY, balances.length) }, () => worker()),
  );

  const ready: P[] = [];
  const failures: ItemFailure[] = [];
  const postponed: TransferItem[] = [];

  for (let i = 0; i < balances.length; i += 1) {
    const balance = balances[i];
    const outcome = outcomes[i];
    if (balance === undefined || outcome === undefined) continue;
    if (outcome.kind === 'ready') ready.push(outcome.prepared);
    else if (outcome.kind === 'failed') failures.push(outcome.failure);
    else postponed.push(balance);
  }

  return { ready, failures, postponed };
}

async function inspectOne<P extends PreparedItem, S extends AccountState>(
  balance: TransferItem,
  context: S,
  budgetMs: number,
  { network, adapter, economics, logger }: InspectBalancesOptions<P, S>,
): Promise<Inspected<P>> {
  try {
    const found = await withTimeLimit(budgetMs, () => adapter.simulate(balance, context));
    if (found.kind === 'failed') {
      return { kind: 'failed', failure: { digest: balance.digest, asset: balance.asset, reason: found.reason } };
    }
    if (found.kind === 'skip') return { kind: 'postponed' };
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
