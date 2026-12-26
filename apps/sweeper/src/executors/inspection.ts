import { mapConcurrently, withTimeLimit, type StructuredLogger } from '@app/domain';
import type { DueBalance, SweepFailure } from '../sweep-store.js';

export const CONCURRENCY = 8;
const LONGEST_LOOK_MS = 10_000;

export interface InspectionContext {
  readonly network: string;
  readonly logger: StructuredLogger;
}

export interface Inspection<Sweep> {
  readonly sweeps: readonly Sweep[];
  readonly failures: readonly SweepFailure[];
  readonly postponed: readonly DueBalance[];
}

export type Finding<Sweep extends { readonly balance: DueBalance }> =
  | Sweep
  | SweepFailure
  | 'later';

/** A balance that nobody can look at only waits itself, and holds up none of the others. */
export async function inspectEach<Sweep extends { readonly balance: DueBalance }>(
  balances: readonly DueBalance[],
  { network, logger }: InspectionContext,
  inspectOne: (balance: DueBalance) => Promise<Finding<Sweep>>,
): Promise<Inspection<Sweep>> {
  const findings = await mapConcurrently(balances, CONCURRENCY, async (balance) => {
    try {
      return await withTimeLimit(LONGEST_LOOK_MS, () => inspectOne(balance));
    } catch (error) {
      const { digest, asset } = balance;
      logger.warn('sweep_not_simulated', {
        network,
        digest: digest.toString('hex'),
        asset,
        error,
      });
      return 'later';
    }
  });
  const conclusive = findings.filter((finding) => finding !== 'later');
  return {
    sweeps: conclusive.filter((finding) => 'balance' in finding),
    failures: conclusive.filter((finding) => 'reason' in finding),
    postponed: balances.filter((_, index) => findings[index] === 'later'),
  };
}
