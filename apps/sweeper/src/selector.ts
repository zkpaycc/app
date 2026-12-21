import { getFamilySpec } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { DataSource } from 'typeorm';

export const FIRST_SWEEP_ACTIVITY_HOLD_MS = 30 * 60 * 1000; // 30 min (`D-40`)
export const MAX_SWEEP_ATTEMPTS = 10;
export const BASE_RETRY_BACKOFF_MS = 60_000; // 1 min doubling to 6 h
export const MAX_RETRY_BACKOFF_MS = 6 * 60 * 60 * 1000;
const SWEEPER_LEASE_TTL_SECONDS = 30;

export interface SweeperLease {
  readonly network: string;
  readonly holder: string;
  readonly fence: bigint;
}

export async function acquireOrRenewSweeperLease(
  ds: DataSource,
  network: string,
  holder: string,
  ttlSeconds = SWEEPER_LEASE_TTL_SECONDS,
): Promise<SweeperLease | null> {
  const rows: Array<{ fence: string; holder: string }> = await ds.query(
    `
    INSERT INTO sweeper_leases (network, holder, fence, expires_at)
    VALUES ($1, $2, 1, now() + ($3 || ' seconds')::interval)
    ON CONFLICT (network) DO UPDATE
    SET holder = CASE
          WHEN sweeper_leases.holder = EXCLUDED.holder OR sweeper_leases.expires_at < now()
          THEN EXCLUDED.holder
          ELSE sweeper_leases.holder
        END,
        fence = CASE
          WHEN sweeper_leases.holder = EXCLUDED.holder THEN sweeper_leases.fence
          WHEN sweeper_leases.expires_at < now() THEN sweeper_leases.fence + 1
          ELSE sweeper_leases.fence
        END,
        expires_at = CASE
          WHEN sweeper_leases.holder = EXCLUDED.holder OR sweeper_leases.expires_at < now()
          THEN EXCLUDED.expires_at
          ELSE sweeper_leases.expires_at
        END
    RETURNING fence::text AS fence, holder
    `,
    [network, holder, String(ttlSeconds)],
  );
  const row = rows[0];
  if (row === undefined || row.holder !== holder) return null;
  return { network, holder, fence: BigInt(row.fence) };
}

export async function releaseSweeperLease(ds: DataSource, lease: SweeperLease): Promise<void> {
  await ds
    .query(
      `DELETE FROM sweeper_leases WHERE network = $1 AND holder = $2 AND fence = $3`,
      [lease.network, lease.holder, lease.fence.toString(10)],
    )
    .catch(() => {});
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
  // Rule applies ONLY when native coin is an option for this payment (`sweeper.md`)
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

/**
 * Selects confirmed, unsettled `(deposit, asset)` candidates for `network` (`SWP-01`, `SWP-11`):
 * - Confirmed transfers ONLY (`t.status = 'confirmed'`, `D-40`).
 * - Home network ONLY (`t.network = p.network`, NEVER wrong-network funds, `D-126`).
 * - Registry assets ONLY (`t.match IN ('expected', 'wrong_asset')`, never `unknown_asset`).
 * - Skips any deposit that already has a non-terminal sweep job (`building`, `signing`, `broadcast`, `included`).
 * - Skips deposits in failure backoff (`next_attempt_at > now()`) or >= 10 failed attempts.
 * - Ordered oldest unsettled first so nothing starves.
 */
export async function selectSweepCandidates(
  ds: DataSource,
  registry: RegistryClient,
  network: string,
  limit = 50,
): Promise<SweepCandidate[]> {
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
    last_checkout_activity_at: Date | string | null;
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
        SUM(s.merchant_amount + s.fee_amount) AS settled_total
      FROM settlements s
      WHERE s.network = $1 AND s.kind = 'swept'
      GROUP BY s.digest, s.network, s.asset
    ),
    active_deposits AS (
      SELECT DISTINCT deposit_bytes
      FROM sweep_jobs
      WHERE network = $1
        AND state IN ('building', 'signing', 'broadcast', 'included')
    ),
    backoff_deposits AS (
      SELECT DISTINCT deposit_bytes
      FROM sweep_jobs
      WHERE network = $1
        AND state = 'failed'
        AND (attempts >= $2 OR next_attempt_at > now())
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
      p.last_checkout_activity_at,
      cs.asset,
      cs.confirmed_total::text AS confirmed_total,
      COALESCE(ss.settled_total, 0)::text AS settled_total,
      cs.oldest_confirmed_at,
      cs.is_wrong_asset
    FROM confirmed_sums cs
    INNER JOIN payments p ON p.digest = cs.digest
    LEFT JOIN settled_sums ss
      ON ss.digest = cs.digest AND ss.network = cs.network AND ss.asset = cs.asset
    LEFT JOIN active_deposits ad ON ad.deposit_bytes = p.deposit_bytes
    LEFT JOIN backoff_deposits bd ON bd.deposit_bytes = p.deposit_bytes
    WHERE cs.confirmed_total > COALESCE(ss.settled_total, 0)
      AND ad.deposit_bytes IS NULL
      AND bd.deposit_bytes IS NULL
    ORDER BY cs.oldest_confirmed_at ASC
    LIMIT $3
    `,
    [network, MAX_SWEEP_ATTEMPTS, limit],
  );

  const candidates: SweepCandidate[] = [];
  for (const r of rows) {
    // Double-check asset is still in this network's registry (`D-140`, `SWP-11`)
    const regAsset = registry.getAsset(r.asset);
    if (regAsset === undefined || regAsset.network !== network) {
      continue;
    }
    const unsettled = BigInt(r.confirmed_total) - BigInt(r.settled_total);
    if (unsettled <= 0n) continue;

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
      lastCheckoutActivityAt:
        r.last_checkout_activity_at === null
          ? null
          : r.last_checkout_activity_at instanceof Date
            ? r.last_checkout_activity_at
            : new Date(r.last_checkout_activity_at),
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

export function computeFailureBackoffMs(attempts: number): number {
  const exp = Math.min(Math.max(0, attempts - 1), 12);
  return Math.min(BASE_RETRY_BACKOFF_MS * 2 ** exp, MAX_RETRY_BACKOFF_MS);
}
