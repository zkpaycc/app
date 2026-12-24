import {
  acquireOrRenewRedisLease,
  releaseRedisLease,
  type RedisFencedLease,
} from '@app/db';
import { getFamilySpec, getFamilySpecForNetwork } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';

export const FIRST_SWEEP_ACTIVITY_HOLD_MS = 30 * 60 * 1000; // 30 min (`D-40`)
export const MAX_SWEEP_ATTEMPTS = 10;
export const BASE_RETRY_BACKOFF_MS = 60_000; // 1 min doubling to 6 h
export const MAX_RETRY_BACKOFF_MS = 6 * 60 * 60 * 1000;
const SWEEPER_LEASE_TTL_MS = 30_000;
const SWEEP_FAILURE_TTL_SECONDS = 24 * 60 * 60;

export interface SweeperLease extends RedisFencedLease {
  readonly network: string;
}

export async function acquireOrRenewSweeperLease(
  redis: Redis,
  network: string,
  holder: string,
  ttlMs = SWEEPER_LEASE_TTL_MS,
): Promise<SweeperLease | null> {
  const lease = await acquireOrRenewRedisLease(redis, `sweeper:${network}`, holder, ttlMs);
  if (lease === null) return null;
  return { ...lease, network };
}

export async function releaseSweeperLease(redis: Redis, lease: SweeperLease): Promise<void> {
  await releaseRedisLease(redis, lease);
}

export interface SweepDepositFailureState {
  readonly attempts: number;
  readonly nextAttemptAtMs: number;
  readonly lastError: string;
  readonly updatedAt: string;
}

function sweepFailureKey(network: string, depositBytes: Buffer): string {
  return `zkpay:sweep:fail:${network}:${depositBytes.toString('hex')}`;
}

export function computeFailureBackoffMs(attempts: number): number {
  const exp = Math.min(Math.max(0, attempts - 1), 12);
  return Math.min(BASE_RETRY_BACKOFF_MS * 2 ** exp, MAX_RETRY_BACKOFF_MS);
}

export async function getSweepDepositFailure(
  redis: Redis,
  network: string,
  depositBytes: Buffer,
): Promise<SweepDepositFailureState | null> {
  try {
    const raw = await redis.get(sweepFailureKey(network, depositBytes));
    if (raw === null) return null;
    return JSON.parse(raw) as SweepDepositFailureState;
  } catch {
    return null;
  }
}

export async function recordSweepDepositFailure(
  redis: Redis,
  network: string,
  depositBytes: Buffer,
  reason: string,
  now = new Date(),
): Promise<SweepDepositFailureState> {
  const prev = await getSweepDepositFailure(redis, network, depositBytes);
  const attempts = (prev?.attempts ?? 0) + 1;
  const next: SweepDepositFailureState = {
    attempts,
    nextAttemptAtMs: now.getTime() + computeFailureBackoffMs(attempts),
    lastError: reason.slice(0, 500),
    updatedAt: now.toISOString(),
  };
  await redis.set(
    sweepFailureKey(network, depositBytes),
    JSON.stringify(next),
    'EX',
    SWEEP_FAILURE_TTL_SECONDS,
  );
  return next;
}

export async function clearSweepDepositFailure(
  redis: Redis,
  network: string,
  depositBytes: Buffer,
): Promise<void> {
  await redis.del(sweepFailureKey(network, depositBytes)).catch(() => {});
}

export interface SweepCandidate {
  readonly network: string;
  readonly family: string;
  readonly digest: Buffer;
  readonly digestHex: string;
  readonly idBytes: Buffer;
  readonly depositBytes: Buffer;
  readonly depositAddress: string;
  readonly destinationBytes: Buffer;
  readonly destinationCaip10: string;
  readonly asset: string;
  readonly paymentAsset: string;
  readonly kind: string;
  readonly lastCheckoutActivityAt: Date | null;
  readonly unsettledAmount: bigint;
  readonly oldestConfirmedAt: Date;
  readonly reason: 'routine' | 'wrong_asset';
}

/**
 * Checks the `D-40` first-sweep rule (never deploy an EVM native-accepting deposit while a
 * checkout quote may be in flight, and never auto-deploy reusable EVM native deposits).
 */
export function isHeldByFirstSweepRule(params: {
  readonly family: string;
  readonly paymentAsset: string;
  readonly kind: string;
  readonly lastCheckoutActivityAt: Date | null;
  readonly depositAlreadyDeployed: boolean;
  readonly now: Date;
}): boolean {
  if (getFamilySpec(params.family)?.capabilities.requiresFirstSweepActivityHold !== true) {
    return false;
  }
  if (params.depositAlreadyDeployed) return false;
  const isNativeOption = params.paymentAsset.includes('/slip44:');
  if (!isNativeOption) return false;

  if (params.kind === 'reusable') {
    return true;
  }

  if (params.lastCheckoutActivityAt !== null) {
    const elapsedMs = params.now.getTime() - params.lastCheckoutActivityAt.getTime();
    if (elapsedMs < FIRST_SWEEP_ACTIVITY_HOLD_MS) {
      return true;
    }
  }
  return false;
}

function deployedAnchors(registry: RegistryClient, network: string): readonly Buffer[] {
  const adapter = getFamilySpecForNetwork(network)?.sdkAdapter;
  if (adapter === undefined) return [];
  return registry
    .getSnapshot()
    .schemeDeployments.filter(({ caip2, status }) => caip2 === network && status !== 'planned')
    .map(({ anchor }) => Buffer.from(adapter.parseAddress(anchor)));
}

/**
 * Selects confirmed, unsettled `(deposit, asset)` candidates for `network` (`SWP-01`, `SWP-11`):
 * - Confirmed incoming transfers ONLY (`direction = 'in' AND status = 'confirmed'`, `D-40`).
 * - Subtracts confirmed sweeps (`direction = 'sweep' AND status = 'confirmed' AND match = 'swept'`).
 * - Home network ONLY (`t.network = p.network`, NEVER wrong-network funds, `D-126`).
 * - Contracts in the registry ONLY: the sweep executors build calls to no other contract.
 * - Registry assets ONLY (`t.match IN ('expected', 'wrong_asset')`, never `unknown_asset`).
 * - Skips any digest with an active in-flight `operator_txs` (`purpose = 'sweep' AND status IN ('signed', 'broadcast')`).
 * - Hydrates `lastCheckoutActivityAt` & filters failure backoff via single batched Redis `MGET`s.
 * - Ordered oldest unsettled first so nothing starves.
 */
export async function selectSweepCandidates(
  ds: DataSource,
  redis: Redis | undefined,
  registry: RegistryClient,
  network: string,
  limit = 50,
  now = new Date(),
): Promise<SweepCandidate[]> {
  const anchors = deployedAnchors(registry, network);
  if (anchors.length === 0) return [];

  const rows: Array<{
    digest: Buffer;
    id_bytes: Buffer;
    family: string;
    network: string;
    deposit_bytes: Buffer;
    deposit_address: string;
    destination: Buffer;
    destination_caip10: string;
    payment_asset: string;
    kind: string;
    asset: string;
    confirmed_total: string;
    settled_total: string;
    oldest_confirmed_at: Date | string;
    is_wrong_asset: boolean;
  }> = await ds.query(
    `
    WITH confirmed_sums AS (
      SELECT
        t.digest,
        t.network,
        t.asset,
        SUM(t.amount) AS confirmed_total,
        MIN(COALESCE(t.confirmed_at, t.block_time)) AS oldest_confirmed_at,
        BOOL_OR(t.match = 'wrong_asset') AS is_wrong_asset
      FROM transfers t
      INNER JOIN payments p ON p.digest = t.digest
      WHERE t.network = $1
        AND p.network = $1
        AND p.anchor = ANY($3::bytea[])
        AND t.direction = 'in'
        AND t.status = 'confirmed'
        AND t.role = 'payment'
        AND t.match IN ('expected', 'wrong_asset')
      GROUP BY t.digest, t.network, t.asset
    ),
    settled_sums AS (
      SELECT
        s.digest,
        s.network,
        s.asset,
        SUM(s.amount + s.fee_amount) AS settled_total
      FROM transfers s
      WHERE s.network = $1
        AND s.direction = 'sweep'
        AND s.status = 'confirmed'
        AND s.match = 'swept'
      GROUP BY s.digest, s.network, s.asset
    ),
    inflight_digests AS (
      SELECT DISTINCT unnest(digests) AS digest
      FROM operator_txs
      WHERE network = $1
        AND purpose = 'sweep'
        AND status IN ('signed', 'broadcast')
    )
    SELECT
      p.digest,
      p.id_bytes,
      p.family,
      p.network,
      p.deposit_bytes,
      p.deposit_address,
      p.destination,
      p.destination_caip10,
      p.asset AS payment_asset,
      p.kind,
      cs.asset,
      cs.confirmed_total::text AS confirmed_total,
      COALESCE(ss.settled_total, 0)::text AS settled_total,
      cs.oldest_confirmed_at,
      cs.is_wrong_asset
    FROM confirmed_sums cs
    INNER JOIN payments p ON p.digest = cs.digest
    LEFT JOIN settled_sums ss
      ON ss.digest = cs.digest AND ss.network = cs.network AND ss.asset = cs.asset
    LEFT JOIN inflight_digests inf ON inf.digest = p.digest
    WHERE cs.confirmed_total > COALESCE(ss.settled_total, 0)
      AND inf.digest IS NULL
    ORDER BY cs.oldest_confirmed_at ASC
    LIMIT $2
    `,
    [network, limit * 2, anchors],
  );

  if (rows.length === 0) return [];

  // Single batched Redis MGET for both checkout activity TTLs (`D-40`) and deposit failure backoff
  let activityValues: Array<string | null> = rows.map(() => null);
  let failureValues: Array<string | null> = rows.map(() => null);
  if (redis !== undefined) {
    const actKeys = rows.map((r) => `zkpay:checkout:active:${r.digest.toString('hex')}`);
    const failKeys = rows.map((r) => sweepFailureKey(network, r.deposit_bytes));
    [activityValues, failureValues] = await Promise.all([
      redis.mget(...actKeys).catch(() => rows.map(() => null)),
      redis.mget(...failKeys).catch(() => rows.map(() => null)),
    ]);
  }

  const nowMs = now.getTime();
  const candidates: SweepCandidate[] = [];

  for (let i = 0; i < rows.length; i += 1) {
    if (candidates.length >= limit) break;
    const r = rows[i];
    if (r === undefined) continue;

    // Double-check asset is still in this network's registry (`D-140`, `SWP-11`)
    const regAsset = registry.getAsset(r.asset);
    if (regAsset === undefined || regAsset.network !== network) {
      continue;
    }

    const unsettled = BigInt(r.confirmed_total) - BigInt(r.settled_total);
    if (unsettled <= 0n) continue;

    // Skip deposits in failure backoff or exhausted attempts
    const rawFail = failureValues[i];
    if (rawFail !== null && rawFail !== undefined) {
      try {
        const fail = JSON.parse(rawFail) as SweepDepositFailureState;
        if (fail.attempts >= MAX_SWEEP_ATTEMPTS || fail.nextAttemptAtMs > nowMs) {
          continue;
        }
      } catch {
        // Ignore malformed cache entry
      }
    }

    let lastCheckoutActivityAt: Date | null = null;
    const rawAct = activityValues[i];
    if (rawAct !== null && rawAct !== undefined) {
      const ms = Number.parseInt(rawAct, 10);
      if (Number.isFinite(ms)) {
        lastCheckoutActivityAt = new Date(ms);
      }
    }

    candidates.push({
      network: r.network,
      family: r.family,
      digest: r.digest,
      digestHex: r.digest.toString('hex'),
      idBytes: r.id_bytes,
      depositBytes: r.deposit_bytes,
      depositAddress: r.deposit_address,
      destinationBytes: r.destination,
      destinationCaip10: r.destination_caip10,
      asset: r.asset,
      paymentAsset: r.payment_asset,
      kind: r.kind,
      lastCheckoutActivityAt,
      unsettledAmount: unsettled,
      oldestConfirmedAt:
        r.oldest_confirmed_at instanceof Date
          ? r.oldest_confirmed_at
          : new Date(r.oldest_confirmed_at),
      reason: r.is_wrong_asset ? 'wrong_asset' : 'routine',
    });
  }

  return candidates;
}
