import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTimeLimit } from './time-limit.js';

describe('withTimeLimit', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes on what the work returns, and waits for nothing after it', async () => {
    await expect(withTimeLimit(1_000, () => Promise.resolve('done'))).resolves.toBe('done');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes on why the work failed', async () => {
    await expect(
      withTimeLimit(1_000, () => Promise.reject(new Error('refused'))),
    ).rejects.toThrow('refused');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails when the work is not done in time, and tells it to stop', async () => {
    let signal: AbortSignal | undefined;
    const work = withTimeLimit(1_000, (given) => {
      signal = given;
      return new Promise(() => {});
    });
    const waiting = expect(work).rejects.toThrow('Not done after 1000 ms');

    await vi.advanceTimersByTimeAsync(999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await waiting;
    expect(signal?.aborted).toBe(true);
  });
});
