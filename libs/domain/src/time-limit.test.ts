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
    await expect(withTimeLimit(Promise.resolve('done'), 1_000)).resolves.toBe('done');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes on why the work failed', async () => {
    await expect(withTimeLimit(Promise.reject(new Error('refused')), 1_000)).rejects.toThrow(
      'refused',
    );
  });

  it('fails when the work is not done in time', async () => {
    const waiting = expect(withTimeLimit(new Promise(() => {}), 1_000)).rejects.toThrow(
      'Not done after 1000 ms',
    );

    await vi.advanceTimersByTimeAsync(1_000);
    await waiting;
  });
});
