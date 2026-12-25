import { mapConcurrently } from '@app/domain';
import type { DueBalance, SweepFailure } from '../sweep-store.js';

export const CONCURRENCY = 8;

export interface Inspection<Sweep> {
  readonly sweeps: readonly Sweep[];
  readonly failures: readonly SweepFailure[];
  readonly postponed: readonly DueBalance[];
}

export type Finding<Sweep extends { readonly balance: DueBalance }> =
  | Sweep
  | SweepFailure
  | 'later';

export async function inspectEach<Sweep extends { readonly balance: DueBalance }>(
  balances: readonly DueBalance[],
  inspectOne: (balance: DueBalance) => Promise<Finding<Sweep>>,
): Promise<Inspection<Sweep>> {
  const findings = await mapConcurrently(balances, CONCURRENCY, inspectOne);
  const conclusive = findings.filter((finding) => finding !== 'later');
  return {
    sweeps: conclusive.filter((finding) => 'balance' in finding),
    failures: conclusive.filter((finding) => 'reason' in finding),
    postponed: balances.filter((_, index) => findings[index] === 'later'),
  };
}
