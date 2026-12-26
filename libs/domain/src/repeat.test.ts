import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../test/eventually.js';
import { setTimeout as wait, waits } from '../../../test/fast-timers.js';
import { WakeUp, repeat, type RepeatOptions } from './repeat.js';

vi.mock('node:timers/promises', () => import('../../../test/fast-timers.js'));

const DAY_MS = 24 * 60 * 60 * 1_000;

describe('repeat', () => {
  let stopping: AbortController;
  let options: RepeatOptions;
  const onError = vi.fn<RepeatOptions['onError']>();

  beforeEach(() => {
    waits.length = 0;
    onError.mockReset();
    stopping = new AbortController();
    options = { everyMs: 1_000, longestWaitMs: 5_000, signal: stopping.signal, onError };
  });

  async function repeatFor(...runs: readonly (() => Promise<void>)[]): Promise<void> {
    const left = [...runs];
    await repeat(async () => {
      const run = left.shift();
      if (left.length === 0) stopping.abort();
      await run?.();
    }, options);
  }

  const succeed = (): Promise<void> => Promise.resolve();

  it('counts the time to the next run from the start of the last', async () => {
    await repeatFor(() => wait(100_000));

    expect(waits).toEqual([100_000, expect.any(Number)]);
    expect(waits[1]).toBeLessThanOrEqual(901);
    expect(waits[1]).toBeGreaterThan(0);
  });

  it('starts the next run at once when the last took longer than the time between two', async () => {
    options = { ...options, everyMs: 10 };

    await repeatFor(() => wait(20_000));

    expect(waits).toEqual([20_000, 0]);
  });

  it('waits twice as long after each failure in a row, up to a limit', async () => {
    const error = new Error('no node answers');
    const fail = (): Promise<void> => Promise.reject(error);

    await repeatFor(fail, fail, fail, fail, succeed, fail);

    expect(waits).toEqual([2_000, 4_000, 5_000, 5_000, expect.any(Number), 2_000]);
    expect(waits[4]).toBeLessThanOrEqual(1_000);
    expect(onError.mock.calls).toEqual([1, 2, 3, 4, 1].map((failures) => [error, failures]));
  });

  it('ends at once when it is stopped between two runs', async () => {
    const run = vi.fn(succeed);
    const running = repeat(run, { ...options, everyMs: DAY_MS });
    await eventually(() => {
      expect(waits).toHaveLength(1);
    });

    stopping.abort();
    await running;

    expect(run).toHaveBeenCalledOnce();
  });

  it('ends after the run that is under way when it is stopped', async () => {
    let isOver = false;

    await repeatFor(async () => {
      await wait(20_000);
      isOver = true;
    });

    expect(isOver).toBe(true);
  });

  describe('with a wake-up', () => {
    const PAUSE_MS = 100;
    let wakeUp: WakeUp;

    beforeEach(() => {
      wakeUp = new WakeUp({ pauseMs: PAUSE_MS });
      options = { ...options, everyMs: DAY_MS, longestWaitMs: DAY_MS, wakeUp };
    });

    const untilItWaitsForADay = (): Promise<void> =>
      eventually(() => {
        expect(waits.at(-1)).toBeGreaterThan(DAY_MS / 2);
      });

    it('does not wait any longer once it is called', async () => {
      const run = vi.fn(succeed);
      const running = repeat(run, options);
      await untilItWaitsForADay();

      wakeUp.call();
      await eventually(() => {
        expect(run).toHaveBeenCalledTimes(2);
      });

      stopping.abort();
      await running;
    });

    it.each([
      ['most of the time to others', DAY_MS, 170, 1_000],
      ['no more than it would without a call', 150, 90, 140],
    ])('leaves %s when a run takes long', async (_case, everyMs, atLeast, atMost) => {
      wakeUp = new WakeUp({ pauseMs: PAUSE_MS, longestShare: 0.1 });
      options = { ...options, everyMs, wakeUp };
      const takeTwentyMs = (): Promise<void> => {
        wakeUp.call();
        return new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
      };

      await repeatFor(takeTwentyMs, succeed);

      expect(waits[0]).toBeGreaterThan(atLeast);
      expect(waits[0]).toBeLessThan(atMost);
    });

    it('runs once more, however often it was called during a run', async () => {
      const run = vi.fn(succeed).mockImplementationOnce(() => {
        wakeUp.call();
        wakeUp.call();
        return succeed();
      });
      const running = repeat(run, options);

      await untilItWaitsForADay();
      expect(run).toHaveBeenCalledTimes(2);

      stopping.abort();
      await running;
    });

    it('pauses between two runs even when it is called all the time', async () => {
      const call = (): Promise<void> => {
        wakeUp.call();
        return succeed();
      };

      await repeatFor(call, call, call);

      const pauses = waits.filter((ms) => ms <= PAUSE_MS && ms > PAUSE_MS / 2);
      expect(pauses).toHaveLength(3);
    });

    it('still waits after a failure', async () => {
      const run = vi.fn(succeed).mockImplementationOnce(() => {
        wakeUp.call();
        return Promise.reject(new Error('the database is down'));
      });
      const running = repeat(run, options);

      await untilItWaitsForADay();
      expect(run).toHaveBeenCalledOnce();

      stopping.abort();
      await running;
    });
  });
});
