import { createRedisClient, publishAssetPolicy } from '@app/db';
import { createLogger } from '@app/domain';
import { createRegistryClient, getSnapshot, type Asset, type RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REDIS_URL } from '../../../../test/stores.js';
import {
  DualSourcePriceReader,
  SweepEconomics,
  computeThresholdsFromCosts,
  type PriceQuote,
} from './economics.js';

const BNB_CHAIN = 'eip155:56';
const BNB = `${BNB_CHAIN}/slip44:60`;
const MINUTE = 60_000;

function registryWith(change: (asset: Asset) => Partial<Asset>): RegistryClient {
  const snapshot = getSnapshot();
  return createRegistryClient({
    ...snapshot,
    assets: snapshot.assets.map((asset) => ({ ...asset, ...change(asset) })),
  });
}

describe('DualSourcePriceReader', () => {
  const read = (primary: Partial<PriceQuote> | null, secondary: Partial<PriceQuote> | null) => {
    const source = (quote: Partial<PriceQuote> | null) => () =>
      Promise.resolve(quote && { priceUsd: 3_000, observedAtMs: Date.now(), ...quote });
    return new DualSourcePriceReader({
      primary: source(primary),
      secondary: source(secondary),
    }).getPriceUsd('ETH');
  };

  it('takes the middle of two prices that agree', async () => {
    expect(await read({ priceUsd: 3_000 }, { priceUsd: 3_020 })).toBe(3_010);
  });

  it.each<[string, Partial<PriceQuote> | null]>([
    ['is more than 2% higher', { priceUsd: 3_062 }],
    ['is more than 2% lower', { priceUsd: 2_939 }],
    ['is older than 10 minutes', { observedAtMs: Date.now() - 11 * MINUTE }],
    ['is not a price', { priceUsd: 0 }],
    ['is not a number', { priceUsd: Number.NaN }],
    ['is not finite', { priceUsd: Number.POSITIVE_INFINITY }],
    ['is missing', null],
  ])('knows no price when that of one source %s', async (_, quote) => {
    expect(await read({}, quote)).toBeNull();
    expect(await read(quote, {})).toBeNull();
  });

  it('knows no price when a source fails', async () => {
    const reader = new DualSourcePriceReader({
      primary: () => Promise.resolve({ priceUsd: 3_000, observedAtMs: Date.now() }),
      secondary: () => Promise.reject(new Error('down')),
    });

    expect(await reader.getPriceUsd('ETH')).toBeNull();
  });
});

describe('SweepEconomics', () => {
  const logger = createLogger('test');
  let redis: Redis;
  const prices = new Map<string, number>();

  beforeAll(() => {
    redis = createRedisClient(REDIS_URL);
  });

  beforeEach(async () => {
    await redis.flushdb();
    prices.clear();
    prices.set('BNB', 600).set('USDT', 1);
  });

  afterAll(async () => {
    await redis.quit();
  });

  const createEconomics = (
    change: Partial<ConstructorParameters<typeof SweepEconomics>[0]> = {},
  ): SweepEconomics => {
    const source = (symbol: string): Promise<PriceQuote | null> => {
      const priceUsd = prices.get(symbol);
      return Promise.resolve(priceUsd === undefined ? null : { priceUsd, observedAtMs: Date.now() });
    };
    return new SweepEconomics({
      network: BNB_CHAIN,
      registry: createRegistryClient(getSnapshot()),
      redis,
      margin: 1.5,
      prices: new DualSourcePriceReader({ primary: source, secondary: source }),
      logger,
      ...change,
    });
  };

  const usdt = getSnapshot().assets.find(
    ({ network, symbol }) => network === BNB_CHAIN && symbol === 'USDT',
  )?.id;
  if (usdt === undefined) throw new Error('USDT is not listed on BNB Smart Chain');

  describe('the smallest balances worth a sweep', () => {
    it('are the thresholds of the assets of the network', async () => {
      const thresholds = await createEconomics().readThresholds();

      expect(thresholds.get(BNB)).toBe(2_000_000_000_000_000n);
      expect(thresholds.get(usdt)).toBe(1_000_000_000_000_000_000n);
      expect([...thresholds.keys()].every((asset) => asset.startsWith(`${BNB_CHAIN}/`))).toBe(true);
    });

    it('rise with the costs we published', async () => {
      const sweepThreshold = 5n * 10n ** 18n;
      const policy = {
        network: BNB_CHAIN,
        asset: usdt,
        minAmount: '0',
        sweepThreshold: sweepThreshold.toString(10),
        inputs: {},
      };
      await publishAssetPolicy(redis, policy, logger);

      expect((await createEconomics().readThresholds()).get(usdt)).toBe(sweepThreshold);
    });

    it('leave out assets that have no figure yet', async () => {
      const registry = registryWith(({ id }) => (id === usdt ? { sweepThreshold: 'TBD' } : {}));

      const thresholds = await createEconomics({ registry }).readThresholds();

      expect(thresholds.has(usdt)).toBe(false);
      expect(thresholds.has(BNB)).toBe(true);
    });

    it('are at least 2, because our fee takes the whole of 1', async () => {
      const registry = registryWith(() => ({ sweepThreshold: '0' }));

      expect((await createEconomics({ registry }).readThresholds()).get(BNB)).toBe(2n);
    });
  });

  describe('whether our fee covers the cost of a sweep', () => {
    const amount = 100n * 10n ** 18n;
    const thirdOfDollar = 10n ** 18n / 1_800n;

    it('compares both in dollars, with the margin on top of the cost', async () => {
      const economics = createEconomics();

      expect(await economics.coversCost(usdt, amount, thirdOfDollar)).toBe(true);
      expect(await economics.coversCost(usdt, amount, thirdOfDollar + thirdOfDollar / 100n)).toBe(
        false,
      );
    });

    it('prices the cost in the coin of the chain', async () => {
      prices.set('BNB', 700).set('ETH', 1);

      expect(await createEconomics().coversCost(usdt, amount, thirdOfDollar)).toBe(false);
    });

    it.each(['BNB', 'USDT'])('is not known without a price of %s, so it does not', async (symbol) => {
      prices.delete(symbol);

      expect(await createEconomics().coversCost(usdt, amount, 0n)).toBe(false);
    });

    it('takes the fee as the contracts do, which round it up', async () => {
      expect(await createEconomics().coversCost(BNB, 201n, 1n)).toBe(true);
    });

    it('does not matter where the money is worthless', async () => {
      const economics = createEconomics({ prices: undefined });

      expect(await economics.coversCost(usdt, 2n, 10n ** 18n)).toBe(true);
    });
  });
});

describe('computeThresholdsFromCosts', () => {
  const costs = {
    firstSweepCostUsd: 0.0228,
    repeatSweepCostUsd: 0.0114,
    assetPriceUsd: 1,
    assetDecimals: 6,
    registryThreshold: 1_000_000n,
    margin: 1.5,
  };

  it('finds the amounts whose 0.5% pays for a sweep with the margin', () => {
    expect(computeThresholdsFromCosts(costs)).toEqual({
      minAmount: 6_840_000n,
      sweepThreshold: 3_420_000n,
    });
  });

  it('never goes below the threshold of the registry', () => {
    expect(
      computeThresholdsFromCosts({ ...costs, registryThreshold: 4_000_000n }).sweepThreshold,
    ).toBe(4_000_000n);
  });
});
