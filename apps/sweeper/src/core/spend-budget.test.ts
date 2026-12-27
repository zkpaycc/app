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

  it('never double-credits when persisted() runs during readFreshSpendable() or after invalidate()', async () => {
    const budget = new SpendBudget(5_000);
    let dbInFlight = 0n;
    const onChain = 200n;

    const r1 = await budget.reserve(WALLET, 100n, onChain);
    const r2 = await budget.reserve(WALLET, 100n, onChain);

    // Caller 3 arrives with stale pre-gate initialSpendable=200n after invalidate();
    // while readFreshSpendable() is mid-flight, r1 commits to DB and calls persisted().
    budget.invalidate();
    const staleRead = vi.fn(async () => {
      const snapshotBeforeR1Commit = onChain - dbInFlight; // 200n (r1 not in DB yet!)
      dbInFlight += 100n;
      r1.persisted(); // pendingPersist drops from 200n -> 100n mid-read!
      await Promise.resolve();
      return snapshotBeforeR1Commit;
    });

    await expect(budget.reserve(WALLET, 100n, onChain, staleRead)).rejects.toThrow(
      InsufficientFundsError,
    );
    dbInFlight += 100n;
    r2.persisted();
    expect(dbInFlight).toBe(200n);
  });
});
