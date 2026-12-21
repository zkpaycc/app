import { getCachedAssetPolicy, setCachedAssetPolicy, type CachedAssetPolicy } from '@app/db';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';

export const FEE_BPS = 50n; // 0.5% (`D-43`)
export const BPS_DENOM = 10_000n;
export const DEFAULT_SWEEPER_MARGIN = 1.5;
export const PRICE_STALENESS_MS = 10 * 60 * 1000; // 10 min (`SWP-02`)
export const MAX_PRICE_DISAGREEMENT_RATIO = 0.02; // 2% (`SWP-02`)
export const POLICY_HYSTERESIS_RATIO = 0.2; // 20% (`SWP-02`)
export const POLICY_FORCE_REFRESH_MS = 24 * 60 * 60 * 1000; // 24 h (`SWP-02`)

export interface FeeSplit {
  readonly balance: bigint;
  readonly feeAmount: bigint;
  readonly merchantAmount: bigint;
}

/**
 * Exact ceiling 0.5% fee split (`D-43`, `D-139`):
 * `fee = ceil(balance * 50 / 10_000)`, `merchant = balance - fee`.
 * For 1 base unit: `fee = 1`, `merchant = 0` -> never swept (`D-139`).
 */
export function computeFeeSplit(balance: bigint): FeeSplit {
  if (balance <= 0n) {
    return { balance: 0n, feeAmount: 0n, merchantAmount: 0n };
  }
  const feeAmount = (balance * FEE_BPS + (BPS_DENOM - 1n)) / BPS_DENOM;
  const merchantAmount = balance > feeAmount ? balance - feeAmount : 0n;
  return { balance, feeAmount, merchantAmount };
}

export interface PriceQuote {
  readonly priceUsd: number;
  readonly observedAtMs: number;
  readonly source: string;
}

export type PriceSourceFn = (symbol: string) => Promise<PriceQuote | null>;

/**
 * Dual-source price reader (`SWP-02`):
 * Fails closed (`null`) if either source is missing, older than 10 minutes,
 * non-positive, or if the two sources disagree by more than 2%.
 */
export class DualSourcePriceReader {
  private readonly primary: PriceSourceFn;
  private readonly secondary: PriceSourceFn;
  private readonly nowMsFn: () => number;

  constructor(options: {
    readonly primary: PriceSourceFn;
    readonly secondary: PriceSourceFn;
    readonly nowMsFn?: () => number;
  }) {
    this.primary = options.primary;
    this.secondary = options.secondary;
    this.nowMsFn = options.nowMsFn ?? (() => Date.now());
  }

  async getPriceUsd(symbol: string): Promise<{ readonly priceUsd: number; readonly sources: readonly string[] } | null> {
    const [a, b] = await Promise.all([
      this.primary(symbol).catch(() => null),
      this.secondary(symbol).catch(() => null),
    ]);
    if (a === null || b === null) return null;
    if (
      !Number.isFinite(a.priceUsd) ||
      !Number.isFinite(b.priceUsd) ||
      a.priceUsd <= 0 ||
      b.priceUsd <= 0
    ) {
      return null;
    }

    const nowMs = this.nowMsFn();
    if (nowMs - a.observedAtMs > PRICE_STALENESS_MS || nowMs - b.observedAtMs > PRICE_STALENESS_MS) {
      return null;
    }

    const high = Math.max(a.priceUsd, b.priceUsd);
    const low = Math.min(a.priceUsd, b.priceUsd);
    if ((high - low) / high > MAX_PRICE_DISAGREEMENT_RATIO) {
      return null;
    }

    return {
      priceUsd: (a.priceUsd + b.priceUsd) / 2,
      sources: [a.source, b.source],
    };
  }
}

export interface SweepEconomicsDecision {
  readonly shouldSweep: boolean;
  readonly reason:
    | 'ok'
    | 'zero_or_dust'
    | 'below_threshold'
    | 'unprofitable'
    | 'no_price';
  readonly feeAmount: bigint;
  readonly merchantAmount: bigint;
  readonly feeValueUsd?: number;
  readonly requiredFeeValueUsd?: number;
}

/**
 * Evaluates live sweep profitability (`SWP-02`, `D-102`, `D-139`, `D-140`):
 * - Refuses 0 or 1-unit dust (`merchantAmount === 0n`).
 * - Refuses balances below `effectiveSweepThreshold`.
 * - Requires `fee_value(balance) >= expectedCostUsd * margin`.
 */
export function evaluateSweepEconomics(params: {
  readonly balance: bigint;
  readonly assetDecimals: number;
  readonly assetPriceUsd: number | null;
  readonly effectiveSweepThreshold: bigint;
  readonly expectedCostUsd: number | null;
  readonly margin?: number;
}): SweepEconomicsDecision {
  const split = computeFeeSplit(params.balance);
  if (split.merchantAmount <= 0n) {
    return {
      shouldSweep: false,
      reason: 'zero_or_dust',
      feeAmount: split.feeAmount,
      merchantAmount: 0n,
    };
  }

  if (params.balance < params.effectiveSweepThreshold) {
    return {
      shouldSweep: false,
      reason: 'below_threshold',
      feeAmount: split.feeAmount,
      merchantAmount: split.merchantAmount,
    };
  }

  if (params.assetPriceUsd === null || params.expectedCostUsd === null) {
    return {
      shouldSweep: false,
      reason: 'no_price',
      feeAmount: split.feeAmount,
      merchantAmount: split.merchantAmount,
    };
  }

  const margin = params.margin ?? DEFAULT_SWEEPER_MARGIN;
  const scale = 10 ** params.assetDecimals;
  const feeValueUsd = (Number(split.feeAmount) / scale) * params.assetPriceUsd;
  const requiredFeeValueUsd = params.expectedCostUsd * margin;

  if (feeValueUsd < requiredFeeValueUsd) {
    return {
      shouldSweep: false,
      reason: 'unprofitable',
      feeAmount: split.feeAmount,
      merchantAmount: split.merchantAmount,
      feeValueUsd,
      requiredFeeValueUsd,
    };
  }

  return {
    shouldSweep: true,
    reason: 'ok',
    feeAmount: split.feeAmount,
    merchantAmount: split.merchantAmount,
    feeValueUsd,
    requiredFeeValueUsd,
  };
}

export function parseRegistryThreshold(raw: string | undefined): bigint {
  return raw !== undefined && /^[0-9]+$/.test(raw) ? BigInt(raw) : 0n;
}

/**
 * Computes `min_amount` and `sweep_threshold` in atomic asset units from USD first/repeat sweep costs
 * (`D-102`, `D-140`, `SWP-02`).
 */
export function computeThresholdsFromCosts(params: {
  readonly firstSweepCostUsd: number;
  readonly repeatSweepCostUsd: number;
  readonly assetPriceUsd: number;
  readonly assetDecimals: number;
  readonly registryThreshold: bigint;
  readonly margin?: number;
}): { readonly minAmount: bigint; readonly sweepThreshold: bigint } {
  const margin = params.margin ?? DEFAULT_SWEEPER_MARGIN;
  const scale = 10 ** params.assetDecimals;

  const minUsd = (params.firstSweepCostUsd * margin) / 0.005;
  const repeatUsd = (params.repeatSweepCostUsd * margin) / 0.005;

  const minAmount = BigInt(Math.ceil((minUsd / params.assetPriceUsd) * scale));
  const computedThreshold = BigInt(Math.ceil((repeatUsd / params.assetPriceUsd) * scale));
  const sweepThreshold =
    computedThreshold > params.registryThreshold ? computedThreshold : params.registryThreshold;

  return { minAmount, sweepThreshold };
}

/**
 * Persists an hourly asset policy recompute in Redis with 20% hysteresis & 24h forced refresh
 * (`SWP-02`, replaces `asset_policies` Postgres table).
 */
export async function upsertAssetPolicyWithHysteresis(
  redis: Redis,
  params: {
    readonly network: string;
    readonly asset: string;
    readonly minAmount: bigint;
    readonly sweepThreshold: bigint;
    readonly inputs: Readonly<Record<string, unknown>>;
    readonly now?: Date;
  },
): Promise<{ readonly changed: boolean; readonly row: CachedAssetPolicy }> {
  const now = params.now ?? new Date();
  const existing = await getCachedAssetPolicy(redis, params.network, params.asset);

  if (existing !== null) {
    const oldThresh = BigInt(existing.sweepThreshold);
    const oldMin = BigInt(existing.minAmount);
    const existingComputedAt = new Date(existing.computedAt);
    const ageMs = now.getTime() - existingComputedAt.getTime();
    const threshDeltaRatio =
      oldThresh > 0n
        ? Math.abs(Number(params.sweepThreshold - oldThresh)) / Number(oldThresh)
        : 1;
    const minDeltaRatio =
      oldMin > 0n ? Math.abs(Number(params.minAmount - oldMin)) / Number(oldMin) : 1;

    const shouldReplace =
      ageMs >= POLICY_FORCE_REFRESH_MS ||
      threshDeltaRatio > POLICY_HYSTERESIS_RATIO ||
      minDeltaRatio > POLICY_HYSTERESIS_RATIO;

    if (!shouldReplace) {
      const refreshed: CachedAssetPolicy = {
        ...existing,
        computedAt: now.toISOString(),
      };
      await setCachedAssetPolicy(redis, refreshed);
      return { changed: false, row: refreshed };
    }

    const updated: CachedAssetPolicy = {
      network: params.network,
      asset: params.asset,
      minAmount: params.minAmount.toString(10),
      sweepThreshold: params.sweepThreshold.toString(10),
      inputs: { ...params.inputs },
      computedAt: now.toISOString(),
    };
    await setCachedAssetPolicy(redis, updated);
    return { changed: true, row: updated };
  }

  const created: CachedAssetPolicy = {
    network: params.network,
    asset: params.asset,
    minAmount: params.minAmount.toString(10),
    sweepThreshold: params.sweepThreshold.toString(10),
    inputs: { ...params.inputs },
    computedAt: now.toISOString(),
  };
  await setCachedAssetPolicy(redis, created);
  return { changed: true, row: created };
}

export async function getEffectiveSweepThreshold(
  redis: Redis | undefined,
  registry: RegistryClient,
  network: string,
  assetId: string,
  now = new Date(),
): Promise<bigint> {
  const regAsset = registry.getAsset(assetId);
  const regThreshold = parseRegistryThreshold(regAsset?.sweepThreshold);
  const policy = await getCachedAssetPolicy(redis, network, assetId);
  if (
    policy !== null &&
    now.getTime() - new Date(policy.computedAt).getTime() <= POLICY_FORCE_REFRESH_MS
  ) {
    const polThresh = parseRegistryThreshold(policy.sweepThreshold);
    if (polThresh > regThreshold) return polThresh;
  }
  return regThreshold;
}
