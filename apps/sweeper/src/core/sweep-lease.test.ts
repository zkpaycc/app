import { createRedisClient } from '@app/db';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { REDIS_URL } from '../../../../test/stores.js';
import { SweepLease } from './sweep-lease.js';

const NETWORK = 'eip155:8453';
const KEY = `zkpay:lease:sweeper:${NETWORK}`;

describe('SweepLease', () => {
  let redis: Redis;
  let ours: SweepLease;
  let theirs: SweepLease;

  beforeAll(() => {
    redis = createRedisClient(REDIS_URL);
  });

  beforeEach(async () => {
    await redis.del(KEY);
    ours = new SweepLease(redis, NETWORK, 'ours');
    theirs = new SweepLease(redis, NETWORK, 'theirs');
  });

  afterAll(async () => {
    await redis.quit();
  });

  it('is held by one sweeper at a time', async () => {
    expect(await ours.renew()).toBe(true);
    expect(await theirs.renew()).toBe(false);

    expect([ours.isHeld, theirs.isHeld]).toEqual([true, false]);
  });

  it('lasts another 30 seconds each time it is renewed', async () => {
    await ours.renew();
    await redis.pexpire(KEY, 1_000);

    expect(await ours.renew()).toBe(true);

    expect(await redis.pttl(KEY)).toBeGreaterThan(29_000);
  });

  it('goes to another sweeper once it is released', async () => {
    await ours.renew();
    await ours.release();

    expect(ours.isHeld).toBe(false);
    expect(await theirs.renew()).toBe(true);
  });

  it('is lost when another sweeper took it over', async () => {
    await ours.renew();
    await redis.set(KEY, 'theirs');

    expect(await ours.renew()).toBe(false);
    await ours.release();

    expect(ours.isHeld).toBe(false);
    expect(await redis.get(KEY)).toBe('theirs');
  });

  it('is not held any longer 30 seconds after Valkey was asked, however late it answered', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(1_000).mockReturnValue(9_000);
    try {
      await ours.renew();
      clock.mockReturnValue(30_999);
      expect(ours.isHeld).toBe(true);

      clock.mockReturnValue(31_000);
      expect(ours.isHeld).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });
});
