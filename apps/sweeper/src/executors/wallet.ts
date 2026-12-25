import type { OperatorTxEntity } from '@app/db';

export function spendableOf(funds: bigint, inFlight: readonly OperatorTxEntity[]): bigint {
  return inFlight.reduce((left, { feeCap }) => left - BigInt(feeCap ?? 0), funds);
}

export function takeAffordable<Sweep extends { readonly feeCap: bigint }>(
  sweeps: readonly Sweep[],
  spendable: bigint,
): Sweep[] {
  let left = spendable;
  return sweeps.filter(({ feeCap }) => {
    left -= feeCap;
    return left >= 0n;
  });
}

export function cannotPay(wallet: string): Error {
  return new Error(`The wallet ${wallet} cannot pay for the next sweep`);
}
