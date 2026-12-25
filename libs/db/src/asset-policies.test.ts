import type { Asset } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { publishAssetPolicy, readSweepThreshold, type AssetPolicy } from './asset-policies.js';
import { createRedisClient } from './redis-clients.js';

const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const KEY = 'zkpay:policy:eip155:8453:eip155:8453/slip44:60';

const ETH: Asset = {
  id: 'eip155:8453/slip44:60',
  network: 'eip155:8453',
  standard: 'native',
  contract: null,
  decimals: 18,
  symbol: 'ETH',
  sweepThreshold: '500',
};

describe('sweep figures of an asset', () => {
  let redis: Redis;

  beforeAll(() => {
    redis = createRedisClient(REDIS_URL);
  });

  beforeEach(async () => {
    await redis.del(KEY);
  });

  afterAll(async () => {
    await redis.quit();
  });

  const publish = (change: Partial<AssetPolicy>): Promise<AssetPolicy> =>
    publishAssetPolicy(redis, {
      network: ETH.network,
      asset: ETH.id,
      minAmount: '2000',
      sweepThreshold: '1000',
      inputs: {},
      ...change,
    });

  describe('the sweep threshold', () => {
    it('is the figure of the registry while we have none of our own', async () => {
      expect(await readSweepThreshold(redis, ETH)).toBe(500n);
    });

    it('is our own figure when that is higher', async () => {
      await publish({ sweepThreshold: '501' });

      expect(await readSweepThreshold(redis, ETH)).toBe(501n);
    });

    it('is never below the figure of the registry', async () => {
      await publish({ sweepThreshold: '499' });

      expect(await readSweepThreshold(redis, ETH)).toBe(500n);
    });

    it('is unknown until the registry has a figure', async () => {
      await publish({ sweepThreshold: '501' });

      expect(await readSweepThreshold(redis, { ...ETH, sweepThreshold: 'TBD-SWP-02' })).toBeNull();
    });
  });

  describe('new figures', () => {
    beforeEach(async () => {
      await publish({ inputs: { run: 1 } });
      await redis.expire(KEY, 60);
    });

    it('are left out while they differ by 20% or less, which renews the current ones', async () => {
      const kept = await publish({ sweepThreshold: '1200', minAmount: '1600', inputs: { run: 2 } });

      expect(kept).toMatchObject({ sweepThreshold: '1000', minAmount: '2000', inputs: { run: 1 } });
      expect(await readSweepThreshold(redis, ETH)).toBe(1000n);
      expect(await redis.ttl(KEY)).toBeGreaterThan(24 * 60 * 60 - 60);
    });

    it.each([{ sweepThreshold: '1201' }, { sweepThreshold: '799' }, { minAmount: '2401' }])(
      'replace the current ones when they differ by more: %j',
      async (change) => {
        expect(await publish(change)).toMatchObject(change);
      },
    );
  });
});
