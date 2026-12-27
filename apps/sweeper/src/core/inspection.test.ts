import { randomBytes } from 'node:crypto';
import { createLogger } from '@app/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DueBalance, InspectOutcome, SweepContext } from './adapter.js';
import { inspectBalances } from './inspection.js';

const NETWORK = 'eip155:1';
const CONTEXT: SweepContext = { spendableNative: 10n ** 18n };

const dueBalances = (count: number): DueBalance[] =>
  Array.from({ length: count }, () => ({
    digest: randomBytes(32),
    asset: `${NETWORK}/slip44:60`,
    threshold: 100n,
    idBytes: randomBytes(52),
    depositAddress: '0xdeposit',
    destination: randomBytes(20),
    attempts: 0,
    lastError: null,
    maxBatchSize: null,
  }));

const readyOf = (balance: DueBalance, onChainAmount = 1_000n): InspectOutcome => ({
  kind: 'ready',
  prepared: {
    balance,
    onChainAmount,
    estimatedCostNative: 10n,
    maxFeeNative: 20n,
  },
});

describe('inspectBalances', () => {
  let logs: unknown[];

  beforeEach(() => {
    logs = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function run(
    balances: readonly DueBalance[],
    inspectBalance: (balance: DueBalance) => Promise<InspectOutcome>,
    options: { coversCost?: boolean; totalTimeoutMs?: number } = {},
  ) {
    const logger = createLogger('test', { sink: (line) => logs.push(JSON.parse(line)) });
    return inspectBalances(balances, CONTEXT, {
      network: NETWORK,
      adapter: { inspectBalance },
      economics: { coversCost: () => Promise.resolve(options.coversCost ?? true) },
      logger,
      ...(options.totalTimeoutMs !== undefined && { totalTimeoutMs: options.totalTimeoutMs }),
    });
  }

  it('separates ready sweeps, simulation failures, and skipped/postponed balances', async () => {
    const [good, bad, early] = dueBalances(3) as [DueBalance, DueBalance, DueBalance];

    const result = await run([good, bad, early], (balance) => {
      if (balance === good) return Promise.resolve(readyOf(balance));
      if (balance === bad) return Promise.resolve({ kind: 'failed', reason: 'frozen' });
      return Promise.resolve({ kind: 'skip' });
    });

    expect(result.ready.map(({ balance }) => balance)).toEqual([good]);
    expect(result.failures).toEqual([{ digest: bad.digest, asset: bad.asset, reason: 'frozen' }]);
    expect(result.postponed).toEqual([early]);
    expect(result.unstarted).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('postpones balances that fail economics coversCost without counting a failure', async () => {
    const [balance] = dueBalances(1) as [DueBalance];

    const result = await run([balance], (item) => Promise.resolve(readyOf(item)), {
      coversCost: false,
    });

    expect(result.ready).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(result.postponed).toEqual([balance]);
  });

  it('postpones only the balance that threw and logs sweep_not_simulated', async () => {
    const [first, unclear, last] = dueBalances(3) as [DueBalance, DueBalance, DueBalance];

    const result = await run([first, unclear, last], (balance) =>
      balance === unclear
        ? Promise.reject(new Error('no answer'))
        : Promise.resolve(readyOf(balance)),
    );

    expect(result.ready.map(({ balance }) => balance)).toEqual([first, last]);
    expect(result.postponed).toEqual([unclear]);
    expect(logs).toMatchObject([
      {
        level: 'warn',
        message: 'sweep_not_simulated',
        network: NETWORK,
        digest: unclear.digest.toString('hex'),
        asset: unclear.asset,
        error: { message: 'no answer' },
      },
    ]);
  });

  it('SWP-18: returns after the 15s pass limit with the 1 ready sweep when 49 hang, leaving unstarted due', async () => {
    const balances = dueBalances(50);
    const fast = balances[3];
    expect(fast).toBeDefined();
    const asked: DueBalance[] = [];

    const inspecting = run(balances, (balance) => {
      asked.push(balance);
      if (balance === fast) return Promise.resolve(readyOf(balance));
      return new Promise(() => undefined);
    });

    await vi.advanceTimersByTimeAsync(15_000);
    const result = await inspecting;

    // Fast balance succeeded immediately; hanging started ones were postponed; unstarted stay untouched!
    expect(result.ready.map(({ balance }) => balance)).toEqual([fast]);
    expect(result.failures).toEqual([]);
    expect(result.postponed.length).toBeGreaterThanOrEqual(8);
    expect(result.postponed.length).toBeLessThan(49);
    expect(result.unstarted.length).toBe(50 - 1 - result.postponed.length);
    // Unstarted balances were never asked and are NOT in postponed
    for (const untouched of result.unstarted) {
      expect(asked).not.toContain(untouched);
      expect(result.postponed).not.toContain(untouched);
    }
  });
});
