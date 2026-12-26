import type { StructuredLogger } from '@app/domain';
import type { Asset } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import { z } from 'zod';

const LIFETIME_SECONDS = 24 * 60 * 60;
const LARGEST_IGNORED_CHANGE = 0.2;

const WHOLE_NUMBER = /^\d+$/;

const AssetPolicySchema = z.object({
  network: z.string(),
  asset: z.string(),
  minAmount: z.string().regex(WHOLE_NUMBER),
  sweepThreshold: z.string().regex(WHOLE_NUMBER),
  inputs: z.record(z.string(), z.unknown()),
});

export type AssetPolicy = Readonly<z.infer<typeof AssetPolicySchema>>;

/** Null while the registry has no figure yet. */
export async function readSweepThreshold(
  redis: Redis,
  { network, id, sweepThreshold }: Asset,
  logger: StructuredLogger,
): Promise<bigint | null> {
  if (!WHOLE_NUMBER.test(sweepThreshold)) return null;
  const listed = BigInt(sweepThreshold);
  const policy = await readAssetPolicy(redis, keyOf(network, id), logger);
  const own = BigInt(policy?.sweepThreshold ?? 0);
  return own > listed ? own : listed;
}

export async function publishAssetPolicy(
  redis: Redis,
  next: AssetPolicy,
  logger: StructuredLogger,
): Promise<AssetPolicy> {
  const key = keyOf(next.network, next.asset);
  const current = await readAssetPolicy(redis, key, logger);
  const isKept =
    current !== null &&
    hardlyDiffer(current.sweepThreshold, next.sweepThreshold) &&
    hardlyDiffer(current.minAmount, next.minAmount);
  const published = isKept ? current : next;
  await redis.set(key, JSON.stringify(published), 'EX', LIFETIME_SECONDS);
  return published;
}

async function readAssetPolicy(
  redis: Redis,
  key: string,
  logger: StructuredLogger,
): Promise<AssetPolicy | null> {
  const stored = await redis.get(key).catch(() => null);
  if (stored === null) return null;
  try {
    return AssetPolicySchema.parse(JSON.parse(stored));
  } catch (error) {
    logger.warn('asset_policy_unreadable', { key, error });
    return null;
  }
}

function hardlyDiffer(current: string, next: string): boolean {
  return Math.abs(Number(next) - Number(current)) <= Number(current) * LARGEST_IGNORED_CHANGE;
}

function keyOf(network: string, asset: string): string {
  return `zkpay:policy:${network}:${asset}`;
}
