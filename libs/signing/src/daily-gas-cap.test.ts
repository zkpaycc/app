import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DailyGasCap } from './daily-gas-cap.js';

const NETWORK = 'eip155:1';

describe('DailyGasCap', () => {
  const readSpent = vi.fn<(network: string, wallet: string) => Promise<bigint>>();
  const refusal = { code: 'daily_gas_cap_exceeded' };
  let cap: DailyGasCap;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    readSpent.mockReset().mockResolvedValue(0n);
    cap = new DailyGasCap({ caps: { [NETWORK]: 100n, 'eip155:56': 100n }, readSpent });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts on from what was spent before the process started', async () => {
    readSpent.mockResolvedValue(70n);

    await cap.take(NETWORK, 'ours', 20n);
    await expect(cap.take(NETWORK, 'ours', 11n)).rejects.toMatchObject(refusal);
    await expect(cap.take(NETWORK, 'ours', 10n)).resolves.toBeUndefined();
  });

  it('counts signatures that are asked for at the same time', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => cap.take(NETWORK, 'ours', 30n)),
    );

    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(3);
    expect(readSpent).toHaveBeenCalledTimes(1);
  });

  it('reads again after a minute, as a new day may have begun or a transaction expired', async () => {
    await cap.take(NETWORK, 'ours', 100n);

    vi.advanceTimersByTime(59_999);
    await expect(cap.take(NETWORK, 'ours', 1n)).rejects.toMatchObject(refusal);

    vi.advanceTimersByTime(1);
    await expect(cap.take(NETWORK, 'ours', 1n)).resolves.toBeUndefined();
  });

  it('refuses while it cannot tell what was spent, and only then', async () => {
    readSpent.mockRejectedValueOnce(new Error('no database'));

    await expect(cap.take(NETWORK, 'ours', 1n)).rejects.toThrow('no database');
    await expect(cap.take(NETWORK, 'ours', 1n)).resolves.toBeUndefined();
  });

  it('counts every wallet and network on its own', async () => {
    readSpent.mockImplementation((network, wallet) =>
      Promise.resolve(network === NETWORK && wallet === 'ours' ? 100n : 0n),
    );

    await expect(cap.take(NETWORK, 'ours', 1n)).rejects.toMatchObject(refusal);
    await expect(cap.take(NETWORK, 'another', 100n)).resolves.toBeUndefined();
    await expect(cap.take('eip155:56', 'ours', 100n)).resolves.toBeUndefined();
  });

  it('limits nothing on a network without a cap', async () => {
    await expect(cap.take('eip155:8453', 'ours', 10n ** 30n)).resolves.toBeUndefined();
    expect(readSpent).not.toHaveBeenCalled();
  });
});
