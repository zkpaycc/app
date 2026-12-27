import { describe, expect, it, vi } from 'vitest';
import { InsufficientFundsError } from './error-policy.js';
import { SpendBudget } from './spend-budget.js';

const WALLET = 'wallet-1';

describe('SpendBudget', () => {
  it('prevents overspending across 16 concurrent callers while holding zero locks across async work', async () => {
    const budget = new SpendBudget(5_000);
    let onChain = 1_000n;
    let dbInFlight = 0n;
    const readFresh = vi.fn(() => Promise.resolve(onChain - dbInFlight));

    const results = await Promise.allSettled(
      Array.from({ length: 16 }, async () => {
        const reservation = await budget.reserve(WALLET, 100n, onChain - dbInFlight, readFresh);
        // Simulate parallel signing + Postgres reserve outside the mutex
        await new Promise((r) => setTimeout(r, 15));
        dbInFlight += 100n;
        reservation.persisted();
        return 'ok';
      }),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(10);
    expect(rejected).toHaveLength(6);
    for (const item of rejected) {
      expect(item.reason).toBeInstanceOf(InsufficientFundsError);
    }
    expect(dbInFlight).toBe(1_000n);
    onChain -= dbInFlight;
    expect(onChain).toBe(0n);
  });

  it('refunds reserved balance cleanly when abort() is called after a signing error', async () => {
    const budget = new SpendBudget(5_000);
    const first = await budget.reserve(WALLET, 100n, 100n);
    first.abort();

    const second = await budget.reserve(WALLET, 100n, 100n);
    second.persisted();
    await expect(budget.reserve(WALLET, 100n, 100n)).rejects.toThrow(InsufficientFundsError);
  });
});
