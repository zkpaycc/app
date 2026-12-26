import { createLogger } from '@app/domain';
import type { Asset } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REDIS_URL } from '../../../test/stores.js';
import { publishAssetPolicy, readSweepThreshold, type AssetPolicy } from './asset-policies.js';
import { createRedisClient } from './redis-clients.js';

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

const POLICY: AssetPolicy = {
  network: ETH.network,
  asset: ETH.id,
  minAmount: '2000',
  sweepThreshold: '1000',
  inputs: {},
};

describe('sweep figures of an asset', () => {
  let redis: Redis;
  let logs: unknown[];
  const logger = createLogger('test', { sink: (line) => logs.push(JSON.parse(line)) });

  beforeAll(() => {
    redis = createRedisClient(REDIS_URL);
  });

  beforeEach(async () => {
    logs = [];
    await redis.del(KEY);
  });

  afterAll(async () => {
    await redis.quit();
  });

  const publish = (change: Partial<AssetPolicy> = {}): Promise<AssetPolicy> =>
    publishAssetPolicy(redis, { ...POLICY, ...change }, logger);

  describe('the sweep threshold', () => {
    it('is the figure of the registry while we have none of our own', async () => {
      expect(await readSweepThreshold(redis, ETH, logger)).toBe(500n);
      expect(logs).toEqual([]);
    });

    it('is our own figure when that is higher', async () => {
      await publish({ sweepThreshold: '501' });

      expect(await readSweepThreshold(redis, ETH, logger)).toBe(501n);
    });

    it('is never below the figure of the registry', async () => {
      await publish({ sweepThreshold: '499' });

      expect(await readSweepThreshold(redis, ETH, logger)).toBe(500n);
    });

    it('is unknown until the registry has a figure', async () => {
      await publish({ sweepThreshold: '501' });

      expect(
        await readSweepThreshold(redis, { ...ETH, sweepThreshold: 'TBD-SWP-02' }, logger),
      ).toBeNull();
    });
  });

  describe.each([
    ['cut off', JSON.stringify(POLICY).slice(0, -1)],
    ['no whole number', JSON.stringify({ ...POLICY, sweepThreshold: '1.5' })],
    ['no number', JSON.stringify({ ...POLICY, minAmount: 'many' })],
    ['missing', JSON.stringify({ ...POLICY, minAmount: undefined })],
  ])('a stored figure that is %s', (_, stored) => {
    beforeEach(async () => {
      await redis.set(KEY, stored);
    });

    it('counts as none, with a warning', async () => {
      expect(await readSweepThreshold(redis, ETH, logger)).toBe(500n);
      expect(logs).toMatchObject([
        { severity: 'WARNING', message: 'asset_policy_unreadable', key: KEY },
      ]);
    });

    it('gives way to the next one', async () => {
      expect(await publish()).toEqual(POLICY);
      expect(await readSweepThreshold(redis, ETH, logger)).toBe(1000n);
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
      expect(await readSweepThreshold(redis, ETH, logger)).toBe(1000n);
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
