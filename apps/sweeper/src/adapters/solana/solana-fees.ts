const MICRO_LAMPORTS_PER_LAMPORT = 1_000_000n;
const NORMAL_PRICE = 5_000n;
const URGENT_PRICE = 150_000n;
const EXTRA_UNITS = 1_000;

export const MOST_COMPUTE_UNITS = 1_400_000;

export const EXPIRED = 'No block took the transaction in time';

export interface ComputeBudget {
  readonly units: number;
  /** In micro-lamports per unit. */
  readonly price: bigint;
}

export function budgetFor(unitsUsed: number, lastError: string | null): ComputeBudget {
  return {
    units: Math.min(Math.ceil(unitsUsed * 1.1) + EXTRA_UNITS, MOST_COMPUTE_UNITS),
    price: lastError === EXPIRED ? URGENT_PRICE : NORMAL_PRICE,
  };
}

export function priorityFeeOf({ units, price }: ComputeBudget): bigint {
  const total = BigInt(units) * price;
  return (total + MICRO_LAMPORTS_PER_LAMPORT - 1n) / MICRO_LAMPORTS_PER_LAMPORT;
}
