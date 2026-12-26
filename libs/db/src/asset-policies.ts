import type { Asset } from '@zkpay/registry';
import type { Redis } from 'ioredis';

const LIFETIME_SECONDS = 24 * 60 * 60;
const LARGEST_IGNORED_CHANGE = 0.2;

export interface AssetPolicy {
  readonly network: string;
  readonly asset: string;
  readonly minAmount: string;
  readonly sweepThreshold: string;
  readonly inputs: Readonly<Record<string, unknown>>;
}

/** Null while the registry has no figure yet. */
export async function readSweepThreshold(
  redis: Redis,
  { network, id, sweepThreshold }: Asset,
): Promise<bigint | null> {
  if (!/^\d+$/.test(sweepThreshold)) return null;
  const listed = BigInt(sweepThreshold);
  const policy = await readAssetPolicy(redis, network, id);
  const own = BigInt(policy?.sweepThreshold ?? 0);
  return own > listed ? own : listed;
}

export async function publishAssetPolicy(redis: Redis, next: AssetPolicy): Promise<AssetPolicy> {
  const current = await readAssetPolicy(redis, next.network, next.asset);
  const isKept =
    current !== null &&
    hardlyDiffer(current.sweepThreshold, next.sweepThreshold) &&
    hardlyDiffer(current.minAmount, next.minAmount);
  const published = isKept ? current : next;
  await redis.set(
    keyOf(next.network, next.asset),
    JSON.stringify(published),
    'EX',
    LIFETIME_SECONDS,
  );
  return published;
}

async function readAssetPolicy(
  redis: Redis,
  network: string,
  asset: string,
): Promise<AssetPolicy | null> {
  const stored = await redis.get(keyOf(network, asset)).catch(() => null);
  return stored === null ? null : (JSON.parse(stored) as AssetPolicy);
}

function hardlyDiffer(current: string, next: string): boolean {
  return Math.abs(Number(next) - Number(current)) <= Number(current) * LARGEST_IGNORED_CHANGE;
}

function keyOf(network: string, asset: string): string {
  return `zkpay:policy:${network}:${asset}`;
}
