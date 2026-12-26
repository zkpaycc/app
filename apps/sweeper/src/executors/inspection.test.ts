import { randomBytes } from 'node:crypto';
import { createLogger } from '@app/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DueBalance } from '../sweep-store.js';
import { inspectEach, type Finding, type Inspection } from './inspection.js';

const NETWORK = 'eip155:1';

interface Sweep {
  readonly balance: DueBalance;
}

const dueBalances = (count: number): DueBalance[] =>
  Array.from({ length: count }, () => ({
    digest: randomBytes(32),
    asset: `${NETWORK}/slip44:60`,
    threshold: 1n,
    idBytes: randomBytes(52),
    depositAddress: '0xdeposit',
    destination: randomBytes(20),
    attempts: 0,
    lastError: null,
  }));

describe('inspectEach', () => {
  let logs: unknown[];

  beforeEach(() => {
    logs = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function inspect(
    balances: readonly DueBalance[],
    inspectOne: (balance: DueBalance) => Promise<Finding<Sweep>>,
  ): Promise<Inspection<Sweep>> {
    const logger = createLogger('test', { sink: (line) => logs.push(JSON.parse(line)) });
    return inspectEach(balances, { network: NETWORK, logger }, inspectOne);
  }

  it('tells apart what to sweep, what would fail and what to look at later', async () => {
    const [good, bad, early] = dueBalances(3) as [DueBalance, DueBalance, DueBalance];
    const failure = { ...bad, reason: 'frozen' };

    const inspection = await inspect([good, bad, early], (balance) => {
      if (balance === good) return Promise.resolve({ balance });
      return Promise.resolve(balance === bad ? failure : 'later');
    });

    expect(inspection).toEqual({
      sweeps: [{ balance: good }],
      failures: [failure],
      postponed: [early],
    });
    expect(logs).toEqual([]);
  });

  it('leaves only the balance for later that cannot be looked at, and names it', async () => {
    const [first, unclear, last] = dueBalances(3) as [DueBalance, DueBalance, DueBalance];

    const inspection = await inspect([first, unclear, last], (balance) =>
      balance === unclear ? Promise.reject(new Error('no answer')) : Promise.resolve({ balance }),
    );

    expect(inspection).toEqual({
      sweeps: [{ balance: first }, { balance: last }],
      failures: [],
      postponed: [unclear],
    });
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

  it('looks at eight balances at a time, and at none for more than 10 seconds', async () => {
    const balances = dueBalances(9);
    const slow = balances.slice(0, 8);
    const lookedAt: DueBalance[] = [];
    const inspecting = inspect(balances, (balance) => {
      lookedAt.push(balance);
      return slow.includes(balance) ? new Promise(() => undefined) : Promise.resolve({ balance });
    });

    await vi.advanceTimersByTimeAsync(9_999);
    expect(lookedAt).toEqual(slow);
    await vi.advanceTimersByTimeAsync(1);

    expect(await inspecting).toEqual({
      sweeps: [{ balance: balances[8] }],
      failures: [],
      postponed: slow,
    });
  });
});
