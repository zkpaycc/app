import { readSweepThreshold } from '@app/db';
import { PROTOCOL_FEE_BPS, splitProtocolFee, type StructuredLogger } from '@app/domain';
import type { Asset, RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';

const BPS = 10_000n;
const FEE_RATE = Number(PROTOCOL_FEE_BPS) / Number(BPS);
const SMALLEST_SWEEP = 2n;
const OLDEST_PRICE_MS = 10 * 60 * 1000;
const LARGEST_PRICE_DIFFERENCE = 0.02;

export interface PriceQuote {
  readonly priceUsd: number;
  readonly observedAtMs: number;
}

export type PriceSource = (symbol: string) => Promise<PriceQuote | null>;

export class DualSourcePriceReader {
  constructor(
    private readonly sources: { readonly primary: PriceSource; readonly secondary: PriceSource },
  ) {}

  async getPriceUsd(symbol: string): Promise<number | null> {
    const [first, second] = await Promise.all([
      readPrice(this.sources.primary, symbol),
      readPrice(this.sources.secondary, symbol),
    ]);
    if (first === null || second === null) return null;
    const isAgreed =
      Math.abs(first - second) <= Math.max(first, second) * LARGEST_PRICE_DIFFERENCE;
    return isAgreed ? (first + second) / 2 : null;
  }
}

async function readPrice(source: PriceSource, symbol: string): Promise<number | null> {
  const quote = await source(symbol).catch(() => null);
  if (quote === null || Date.now() - quote.observedAtMs > OLDEST_PRICE_MS) return null;
  return Number.isFinite(quote.priceUsd) && quote.priceUsd > 0 ? quote.priceUsd : null;
}

export interface SweepEconomicsOptions {
  readonly network: string;
  readonly registry: RegistryClient;
  readonly redis: Redis;
  readonly margin: number;
  /** Without them every sweep counts as worth its cost, which is right on a testnet. */
  readonly prices?: DualSourcePriceReader | undefined;
  readonly logger: StructuredLogger;
}

export class SweepEconomics {
  private readonly assets: ReadonlyMap<string, Asset>;

  constructor(private readonly options: SweepEconomicsOptions) {
    const { assets } = options.registry.getSnapshot();
    this.assets = new Map(
      assets.filter(({ network }) => network === options.network).map((asset) => [asset.id, asset]),
    );
  }

  async readThresholds(): Promise<Map<string, bigint>> {
    const { redis, logger } = this.options;
    const thresholds = await Promise.all(
      [...this.assets].map(async ([id, asset]): Promise<[string, bigint][]> => {
        const threshold = await readSweepThreshold(redis, asset, logger);
        if (threshold === null) return [];
        return [[id, threshold > SMALLEST_SWEEP ? threshold : SMALLEST_SWEEP]];
      }),
    );
    return new Map(thresholds.flat());
  }

  /** `cost` is in the smallest unit of the chain's own coin. */
  async coversCost(assetId: string, amount: bigint, cost: bigint): Promise<boolean> {
    const { prices, margin } = this.options;
    if (prices === undefined) return true;
    const { fee } = splitProtocolFee(amount);
    const [earned, spent] = await Promise.all([
      valueInUsd(prices, this.assets.get(assetId), fee),
      valueInUsd(
        prices,
        [...this.assets.values()].find(({ contract }) => contract === null),
        cost,
      ),
    ]);
    return earned !== null && spent !== null && earned >= spent * margin;
  }
}

async function valueInUsd(
  prices: DualSourcePriceReader,
  asset: Asset | undefined,
  amount: bigint,
): Promise<number | null> {
  if (asset === undefined) return null;
  const price = await prices.getPriceUsd(asset.symbol);
  return price === null ? null : (Number(amount) / 10 ** asset.decimals) * price;
}

export function computeThresholdsFromCosts(costs: {
  readonly firstSweepCostUsd: number;
  readonly repeatSweepCostUsd: number;
  readonly assetPriceUsd: number;
  readonly assetDecimals: number;
  readonly registryThreshold: bigint;
  readonly margin: number;
}): { readonly minAmount: bigint; readonly sweepThreshold: bigint } {
  const amountFor = (costUsd: number): bigint => {
    const amount = (costUsd * costs.margin) / FEE_RATE / costs.assetPriceUsd;
    return BigInt(Math.ceil(amount * 10 ** costs.assetDecimals));
  };
  const sweepThreshold = amountFor(costs.repeatSweepCostUsd);
  return {
    minAmount: amountFor(costs.firstSweepCostUsd),
    sweepThreshold:
      sweepThreshold > costs.registryThreshold ? sweepThreshold : costs.registryThreshold,
  };
}
