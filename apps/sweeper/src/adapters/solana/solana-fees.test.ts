import { describe, expect, it } from 'vitest';
import { EXPIRED, MOST_COMPUTE_UNITS, budgetFor, priorityFeeOf } from './solana-fees.js';

describe('the compute budget of a Solana transaction', () => {
  it('leaves proportional headroom above what the simulation used', () => {
    expect(budgetFor(30_000, null).units).toBe(34_000);
    expect(budgetFor(5_329, null).units).toBe(6_862);
  });

  it('never asks for more than a transaction may use', () => {
    expect(budgetFor(MOST_COMPUTE_UNITS - 1, null).units).toBe(MOST_COMPUTE_UNITS);
  });

  it('offers a higher price only after no block took the last transaction', () => {
    const { price } = budgetFor(30_000, null);

    expect(budgetFor(30_000, 'The transaction failed').price).toBe(price);
    expect(budgetFor(30_000, EXPIRED).price).toBeGreaterThan(price);
  });

  it('costs whole lamports, rounded up', () => {
    expect(priorityFeeOf({ units: 200, price: 5_000n })).toBe(1n);
    expect(priorityFeeOf({ units: 201, price: 5_000n })).toBe(2n);
  });
});
