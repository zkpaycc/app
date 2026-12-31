import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startApi, type TestApi } from '../../../../test/api.js';
import { eventually } from '../../../../test/eventually.js';

const LIMIT = { key: 'calls:of-someone', limit: 2, windowSeconds: 60 };

describe('a rate limit', () => {
  let api: TestApi;

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    await api.redis.flushdb();
  });

  afterAll(async () => {
    await api.close();
  });

  const call = (change: Partial<typeof LIMIT & { failClosed: boolean }> = {}): Promise<void> =>
    api.runtime.enforceRateLimit({ ...LIMIT, ...change });

  it('refuses what comes after the limit, and says how long', async () => {
    await call();
    await call();

    await expect(call()).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
      retryAfterSeconds: 60,
    });
  });

  it('starts over when its window has ended', async () => {
    await call({ limit: 1, windowSeconds: 1 });
    await expect(call({ limit: 1, windowSeconds: 1 })).rejects.toThrow();

    await eventually(() => call({ limit: 1, windowSeconds: 1 }));
  });

  it('ends a window that would never end', async () => {
    await api.redis.set(LIMIT.key, 2);

    await expect(call()).rejects.toMatchObject({ retryAfterSeconds: 60 });
  });

  it('never asks a caller to wait 0 seconds near the end of a window', async () => {
    await api.redis.set(LIMIT.key, 2, 'PX', 250);

    await expect(call()).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
      retryAfterSeconds: 1,
      message: 'Too many calls. Try again in 1 seconds.',
    });
  });

  it('lets calls through while Valkey cannot count them, except where each one must count', async () => {
    const count = vi.spyOn(api.redis, 'eval').mockRejectedValue(new Error('Connection is closed.'));

    await expect(call()).resolves.toBeUndefined();
    await expect(call({ failClosed: true })).rejects.toMatchObject({ status: 503 });

    count.mockRestore();
  });
});
