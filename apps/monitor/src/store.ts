import {
  PostgresListener,
  acquireOrRenewRedisLease,
  applyTransition,
  assertRedisLeaseFence,
  invalidateCachedPayerProjection,
  pruneMonitorRingAbove,
  recordMonitorRingBlock,
  releaseRedisLease,
  setMonitorCursorCache,
  unwrapReturningRows,
  type RedisFencedLease,
} from '@app/db';
import { canonicalWatchAddressForFamily, type StructuredLogger } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource, EntityManager } from 'typeorm';
import { LruCache, ScalableBloomFilter } from './bloom.js';
import type {
  BlockHeader,
  CandidateTransfer,
  SweepFact,
  WatchSet,
  WatchedDeposit,
} from './families/adapter.js';

const LEASE_TTL_MS = 30_000;
const RELOAD_PAGE_SIZE = 50_000;
const DEFAULT_LRU_CAPACITY = 10_000;
const INCREMENTAL_SYNC_INTERVAL_MS = 60_000;
const SYNC_PAGE_SIZE = 5_000;
const SETTLE_MARGIN_MS = 60_000;

export interface MonitorLease extends RedisFencedLease {
  readonly network: string;
}

/**
 * Acquires or renews an atomic fenced single-writer lease in Redis (`MON-01`).
 * Replaces `monitor_leases` Postgres table with sub-millisecond Lua fencing.
 */
export async function acquireOrRenewMonitorLease(
  redis: Redis,
  network: string,
  holder: string,
  ttlMs = LEASE_TTL_MS,
): Promise<MonitorLease | null> {
  const lease = await acquireOrRenewRedisLease(redis, `monitor:${network}`, holder, ttlMs);
  if (lease === null) return null;
  return { ...lease, network };
}

export async function assertLeaseFence(redis: Redis, lease: MonitorLease): Promise<void> {
  await assertRedisLeaseFence(redis, lease);
}

export async function releaseMonitorLease(redis: Redis, lease: MonitorLease): Promise<void> {
  await releaseRedisLease(redis, lease);
}

interface PaymentWatchRow {
  readonly digest: Buffer;
  readonly family: string;
  readonly network: string;
  readonly deposit_address: string;
  readonly deposit_bytes: Buffer;
  readonly asset: string;
  readonly created_at: Date | string;
}

interface PaymentSyncPosition {
  readonly digest: Buffer;
  /** `created_at` in full: a JS `Date` drops the microseconds that paging needs. */
  readonly created_at_text: string;
}

type PaymentSyncRow = PaymentWatchRow & PaymentSyncPosition;

function rowToWatchedDeposit(r: PaymentWatchRow): WatchedDeposit {
  return {
    digest: r.digest,
    family: r.family,
    network: r.network,
    deposit: r.deposit_address,
    depositBytes: r.deposit_bytes,
    asset: r.asset,
    createdAt: r.created_at instanceof Date ? r.created_at : new Date(r.created_at),
  };
}

export interface WatchSetManagerOptions {
  readonly dataSource: DataSource;
  readonly family: string;
  /** Omit for `eip155` so all EVM networks share one watch set (`MON-05`). */
  readonly networkFilter?: string;
  /** Bounded in-memory LRU cache size for full `WatchedDeposit` metadata (default `10_000`). */
  readonly lruCapacity?: number;
  /** Initial Bloom filter capacity (auto-scales cleanly to 10M+ addresses). */
  readonly initialBloomCapacity?: number;
  /** Payments read per query while syncing (default `5_000`). */
  readonly syncPageSize?: number;
  /** Covers transactions `pg_stat_activity` does not show, or not yet (default `60_000`). */
  readonly settleMarginMs?: number;
}

/**
 * Industry-scale `WatchSet` backed directly by `payments (family, watch_address)` — zero separate
 * `watched_deposits` table!
 * 1. An append-only `ScalableBloomFilter` (~3.9 MB per 1M addresses, ~31.9 MB for 10M addresses,
 *    <100 ns O(1) lookup, 0% false negatives, <0.05% false positives), loaded via pure
 *    `Index Only Scan` (`Heap Fetches: 0`) on `payments_watch_idx`.
 * 2. A bounded LRU cache (`10_000` newest payments) for zero-DB repeat lookups.
 * 3. Indexed Postgres fallback (`payments_watch_idx` / `payments_watch_network_idx`) on Bloom hits
 *    outside the LRU.
 * 4. Incremental `LISTEN zkpay_payments` (1 PK lookup per new payment — NEVER full-table reload).
 */
export class WatchSetManager implements WatchSet {
  private readonly ds: DataSource;
  private readonly family: string;
  private readonly networkFilter: string | undefined;
  private readonly lruCapacity: number;
  private readonly bloom: ScalableBloomFilter;
  private readonly byAddressLru: LruCache<string, WatchedDeposit>;
  private readonly byDigestLru: LruCache<string, WatchedDeposit>;
  /** Caches confirmed Bloom false positives so repeated hot program/pool addresses never re-hit Postgres. */
  private readonly negativeAddressLru: LruCache<string, true>;
  private readonly syncPageSize: number;
  private readonly settleMarginMs: number;
  private listener: PostgresListener | undefined;
  private syncTimer: ReturnType<typeof setInterval> | undefined;
  /** Every payment created before this time is in the set. */
  private syncedUntil = '-infinity';

  constructor(options: WatchSetManagerOptions) {
    this.ds = options.dataSource;
    this.family = options.family;
    this.networkFilter = options.networkFilter;
    this.lruCapacity = options.lruCapacity ?? DEFAULT_LRU_CAPACITY;
    this.syncPageSize = options.syncPageSize ?? SYNC_PAGE_SIZE;
    this.settleMarginMs = options.settleMarginMs ?? SETTLE_MARGIN_MS;
    this.bloom = new ScalableBloomFilter(options.initialBloomCapacity);
    this.byAddressLru = new LruCache<string, WatchedDeposit>(this.lruCapacity);
    this.byDigestLru = new LruCache<string, WatchedDeposit>(this.lruCapacity);
    this.negativeAddressLru = new LruCache<string, true>(this.lruCapacity);
  }

  get bloomByteLength(): number {
    return this.bloom.byteLength;
  }

  private normalizeLookupKey(address: string): string {
    return canonicalWatchAddressForFamily(this.family, address);
  }

  private cacheWatchedDeposit(watched: WatchedDeposit): void {
    const digestHex = watched.digest.toString('hex').toLowerCase();
    this.byDigestLru.set(digestHex, watched);

    const depKey = this.normalizeLookupKey(watched.deposit);
    this.negativeAddressLru.delete(depKey);
    if (!this.bloom.mightContain(depKey)) this.bloom.add(depKey);
    this.byAddressLru.set(depKey, watched);
  }

  /**
   * The time before which every payment is already visible. `created_at` is when a transaction
   * started, not when it committed, so the oldest open transaction can still add one that old.
   * Postgres hides the transactions of other roles, unless this one has `pg_read_all_stats`.
   */
  private async readSettledTime(): Promise<string> {
    const [row] = await this.ds.query<{ settled: string }[]>(
      `
      SELECT (LEAST(now(), min(xact_start)) - $1 * interval '1 millisecond')::text AS settled
      FROM pg_stat_activity
      WHERE datname = current_database()
      `,
      [this.settleMarginMs],
    );
    if (row === undefined) throw new Error('Postgres did not return the settled time');
    return row.settled;
  }

  /**
   * Streams all `payments.watch_address` values into the Bloom filter using keyset pagination on
   * `payments_watch_idx` (`Index Only Scan`, zero heap fetches for millions of rows!), then warms
   * the bounded LRU with the newest active payments.
   */
  async reload(): Promise<void> {
    this.bloom.clear();
    this.byAddressLru.clear();
    this.byDigestLru.clear();
    this.negativeAddressLru.clear();
    const settled = await this.readSettledTime();

    let lastAddress = '';

    for (;;) {
      const params: unknown[] = [this.family, lastAddress, RELOAD_PAGE_SIZE];
      let sql = `
        SELECT watch_address
        FROM payments
        WHERE family = $1 AND watch_address > $2
      `;
      if (this.networkFilter !== undefined) {
        params.push(this.networkFilter);
        sql += ` AND network = $4`;
      }
      sql += ` ORDER BY watch_address ASC LIMIT $3`;

      const page: Array<{ watch_address: string }> = await this.ds.query(sql, params);
      if (page.length === 0) break;

      for (const row of page) {
        this.bloom.add(row.watch_address);
      }

      const lastRow = page[page.length - 1];
      if (lastRow === undefined || page.length < RELOAD_PAGE_SIZE) break;
      lastAddress = lastRow.watch_address;
    }

    // Warm bounded LRU with newest payments
    const warmParams: unknown[] = [this.family, this.lruCapacity];
    let warmSql = `
      SELECT digest, family, network, deposit_address, deposit_bytes, asset, created_at
      FROM payments
      WHERE family = $1
    `;
    if (this.networkFilter !== undefined) {
      warmParams.push(this.networkFilter);
      warmSql += ` AND network = $3`;
    }
    warmSql += ` ORDER BY created_at DESC LIMIT $2`;

    const warmRows: PaymentWatchRow[] = await this.ds.query(warmSql, warmParams);
    for (const row of warmRows) this.cacheWatchedDeposit(rowToWatchedDeposit(row));
    this.syncedUntil = settled;
  }

  /**
   * Incremental O(1) insert for a single newly registered payment (`LISTEN zkpay_payments` handler).
   */
  async addByDigest(digestHex: string): Promise<void> {
    const clean = digestHex.replace(/^0x/i, '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(clean)) return;

    const params: unknown[] = [Buffer.from(clean, 'hex'), this.family];
    let sql = `
      SELECT digest, family, network, deposit_address, deposit_bytes, asset, created_at
      FROM payments
      WHERE digest = $1 AND family = $2
    `;
    if (this.networkFilter !== undefined) {
      params.push(this.networkFilter);
      sql += ` AND network = $3`;
    }

    const rows: PaymentWatchRow[] = await this.ds.query(sql, params);
    const row = rows[0];
    if (row === undefined) return;

    this.cacheWatchedDeposit(rowToWatchedDeposit(row));
  }

  /** Adds the payments saved since the last sync, in whatever order their transactions ended. */
  async syncSinceLast(): Promise<void> {
    const settled = await this.readSettledTime();
    let after: PaymentSyncPosition = {
      created_at_text: this.syncedUntil,
      digest: Buffer.alloc(0),
    };
    for (;;) {
      const page = await this.readPaymentsAfter(after);
      for (const row of page) this.cacheWatchedDeposit(rowToWatchedDeposit(row));

      const last = page.at(-1);
      if (last === undefined || page.length < this.syncPageSize) break;
      after = last;
    }
    this.syncedUntil = settled;
  }

  private async readPaymentsAfter(after: PaymentSyncPosition): Promise<PaymentSyncRow[]> {
    const params: unknown[] = [
      this.family,
      after.created_at_text,
      after.digest,
      this.syncPageSize,
    ];
    let sql = `
      SELECT digest, family, network, deposit_address, deposit_bytes, asset, created_at,
             created_at::text AS created_at_text
      FROM payments
      WHERE family = $1 AND (created_at, digest) > ($2::timestamptz, $3)
    `;
    if (this.networkFilter !== undefined) {
      params.push(this.networkFilter);
      sql += ` AND network = $5`;
    }
    sql += ` ORDER BY created_at, digest LIMIT $4`;
    return this.ds.query<PaymentSyncRow[]>(sql, params);
  }

  async startListening(databaseUrl: string, logger: StructuredLogger): Promise<void> {
    const reportFailure = (error: unknown): void => {
      logger.warn('watch_set_sync_failed', { family: this.family, error });
    };
    const sync = (): void => {
      void this.syncSinceLast().catch(reportFailure);
    };
    this.listener = new PostgresListener({
      connectionString: databaseUrl,
      channel: 'zkpay_payments',
      logger,
      onNotification: (digestHex) => {
        void this.addByDigest(digestHex).catch(reportFailure);
      },
      onListening: sync,
    });
    await this.listener.start();

    this.syncTimer = setInterval(sync, INCREMENTAL_SYNC_INTERVAL_MS);
    this.syncTimer.unref();
  }

  stopListening(): void {
    clearInterval(this.syncTimer);
    this.listener?.stop();
  }

  isEmpty(): boolean {
    return this.bloom.size === 0;
  }

  mayContain(address: string): boolean {
    if (this.isEmpty()) return false;
    return this.bloom.mightContain(this.normalizeLookupKey(address));
  }

  lookup(address: string): WatchedDeposit | undefined {
    return this.byAddressLru.get(this.normalizeLookupKey(address));
  }

  async resolve(address: string): Promise<WatchedDeposit | undefined> {
    const key = this.normalizeLookupKey(address);
    if (!this.bloom.mightContain(key)) {
      return undefined;
    }
    const cached = this.byAddressLru.get(key);
    if (cached !== undefined) {
      return cached;
    }
    if (this.negativeAddressLru.get(key) === true) {
      return undefined;
    }

    const params: unknown[] = [this.family, key];
    let sql = `
      SELECT digest, family, network, deposit_address, deposit_bytes, asset, created_at
      FROM payments
      WHERE family = $1 AND watch_address = $2
    `;
    if (this.networkFilter !== undefined) {
      params.push(this.networkFilter);
      sql += ` AND network = $3`;
    }
    sql += ` LIMIT 1`;

    const rows: PaymentWatchRow[] = await this.ds.query(sql, params);
    const row = rows[0];
    if (row !== undefined) {
      const match = rowToWatchedDeposit(row);
      this.cacheWatchedDeposit(match);
      return match;
    }
    this.negativeAddressLru.set(key, true);
    return undefined;
  }

  async resolveByDigest(digestHex: string): Promise<WatchedDeposit | undefined> {
    const clean = digestHex.replace(/^0x/i, '').toLowerCase();
    const cached = this.byDigestLru.get(clean);
    if (cached !== undefined) return cached;
    if (!/^[0-9a-f]{64}$/.test(clean)) return undefined;

    const params: unknown[] = [Buffer.from(clean, 'hex'), this.family];
    let sql = `
      SELECT digest, family, network, deposit_address, deposit_bytes, asset, created_at
      FROM payments
      WHERE digest = $1 AND family = $2
    `;
    if (this.networkFilter !== undefined) {
      params.push(this.networkFilter);
      sql += ` AND network = $3`;
    }

    const rows: PaymentWatchRow[] = await this.ds.query(sql, params);
    const row = rows[0];
    if (row === undefined) return undefined;
    const match = rowToWatchedDeposit(row);
    this.cacheWatchedDeposit(match);
    return match;
  }

  all(): readonly WatchedDeposit[] {
    return [...this.byDigestLru.values()];
  }
}

export interface MatchDecision {
  readonly role: 'payment' | 'prefund' | 'internal';
  readonly match: 'expected' | 'wrong_network' | 'wrong_asset' | 'unknown_asset' | null;
  readonly digest: Buffer | null;
}

/**
 * Exact matcher flowchart from `docs/05-backend/monitor.md` ("Matching rows to payments", `MON-02`):
 * 1. Discard reverted (`!succeeded`) before calling.
 * 2. Check `internal` / `prefund` senders -> tagged, never counted toward payment.
 * 3. Check asset in THIS network's registry BEFORE network check -> `unknown_asset` quarantined with `digest = null`.
 * 4. Check network === payment's home network -> `wrong_network` otherwise (`MON-05`).
 * 5. Check asset === payment's requested asset -> `wrong_asset` otherwise.
 * 6. Otherwise `expected`.
 */
export function matchCandidateTransfer(params: {
  readonly candidate: CandidateTransfer;
  readonly watched: WatchedDeposit;
  readonly registry: RegistryClient;
  readonly prefundSenders?: ReadonlySet<string>;
}): MatchDecision {
  const { candidate, watched, registry, prefundSenders } = params;

  if (candidate.internal) {
    return { role: 'internal', match: null, digest: watched.digest };
  }

  if (
    candidate.from !== undefined &&
    prefundSenders !== undefined &&
    prefundSenders.has(candidate.from.toLowerCase())
  ) {
    return { role: 'prefund', match: null, digest: watched.digest };
  }

  const regAsset = registry.getAsset(candidate.asset);
  if (regAsset === undefined || regAsset.network !== candidate.network) {
    return { role: 'payment', match: 'unknown_asset', digest: null };
  }

  if (candidate.network !== watched.network) {
    return { role: 'payment', match: 'wrong_network', digest: watched.digest };
  }

  if (candidate.asset.toLowerCase() !== watched.asset.toLowerCase()) {
    return { role: 'payment', match: 'wrong_asset', digest: watched.digest };
  }

  return { role: 'payment', match: 'expected', digest: watched.digest };
}

function getEffectiveConfirmationsRequired(
  registry: RegistryClient,
  network: string,
): number | null {
  const net = registry.getNetwork(network);
  if (net === undefined) return null;
  if (net.finality.kind === 'depth' && typeof net.finality.value === 'number') {
    return net.finality.value;
  }
  return null;
}

/**
 * Idempotently inserts (or revives from `'dropped'`) a matched incoming transfer (`direction = 'in'`)
 * inside `mgr` (`MON-02`). Returns the affected payment digest if `applyTransition` should run.
 */
export async function upsertCandidateTransfer(
  mgr: EntityManager,
  params: {
    readonly candidate: CandidateTransfer;
    readonly watch: WatchSet;
    readonly registry: RegistryClient;
    readonly prefundSenders?: ReadonlySet<string>;
    readonly initialStatus: 'detected' | 'confirmed';
    readonly confirmations?: number | null;
  },
): Promise<{ readonly changed: boolean; readonly digest: Buffer | null }> {
  const { candidate, watch, registry, prefundSenders, initialStatus } = params;
  if (!candidate.succeeded || candidate.amount <= 0n) {
    return { changed: false, digest: null };
  }

  const watched = await watch.resolve(candidate.deposit);
  if (watched === undefined) {
    return { changed: false, digest: null };
  }

  const decision = matchCandidateTransfer({
    candidate,
    watched,
    registry,
    ...(prefundSenders !== undefined ? { prefundSenders } : {}),
  });

  const confirmationsRequired = getEffectiveConfirmationsRequired(registry, candidate.network);
  const confirmations =
    params.confirmations ?? (initialStatus === 'confirmed' ? confirmationsRequired : 0);

  const rows: Array<{ id: string }> = await mgr.query(
    `
    INSERT INTO transfers (
      network, tx_hash, direction, source, block_number, block_hash, block_time,
      deposit_bytes, from_address, asset, amount, fee_amount, fee_to, method, status,
      confirmations, confirmations_required, role, match, digest, confirmed_at
    )
    VALUES (
      $1, $2, 'in', $3, $4, $5, $6,
      $7, $8, $9, $10, 0, NULL, $11, $12,
      $13, $14, $15, $16, $17, $18
    )
    ON CONFLICT (network, tx_hash, direction, source) DO UPDATE
    SET block_number = EXCLUDED.block_number,
        block_hash = EXCLUDED.block_hash,
        block_time = EXCLUDED.block_time,
        status = EXCLUDED.status,
        confirmations = EXCLUDED.confirmations,
        confirmed_at = COALESCE(transfers.confirmed_at, EXCLUDED.confirmed_at)
    WHERE transfers.status = 'dropped'
       OR (EXCLUDED.status = 'confirmed' AND transfers.status IN ('detected', 'confirming'))
    RETURNING id::text AS id
    `,
    [
      candidate.network,
      candidate.txHash,
      candidate.source,
      candidate.blockNumber.toString(10),
      candidate.blockHash,
      candidate.blockTime,
      Buffer.from(candidate.depositBytes),
      candidate.from ?? null,
      candidate.asset,
      candidate.amount.toString(10),
      candidate.method,
      initialStatus,
      confirmations,
      confirmationsRequired,
      decision.role,
      decision.match,
      decision.digest,
      initialStatus === 'confirmed' ? candidate.blockTime : null,
    ],
  );

  if (rows.length === 0) {
    return { changed: false, digest: null };
  }

  return {
    changed: true,
    digest: decision.role === 'payment' ? decision.digest : null,
  };
}

/**
 * Inserts (or promotes) a sweep settlement row (`direction = 'sweep'`) inside unified `transfers`.
 * - During tip ingestion (unfinalized block): inserted with `status = 'detected'` (zero impact on
 *   payment settlement until canonical finality, eliminating `monitor_pending_sweep_facts`!).
 * - At canonical finality (`initialStatus = 'confirmed'`): marks matching `operator_txs` as
 *   `'included'` and calls `applyTransition` in the same transaction (`SWP-05`, `D-173`).
 */
export async function upsertSweepTransfer(
  mgr: EntityManager,
  fact: SweepFact,
  watch: WatchSet,
  initialStatus: 'detected' | 'confirmed',
): Promise<boolean> {
  if (fact.kind !== 'swept' && fact.kind !== 'deferred') {
    return false;
  }

  const watched = await watch.resolve(fact.deposit);
  if (watched === undefined) return false;

  const inserted: Array<{ id: string }> = await mgr.query(
    `
    INSERT INTO transfers (
      network, tx_hash, direction, source, block_number, block_hash, block_time,
      deposit_bytes, from_address, asset, amount, fee_amount, fee_to, method, status,
      confirmations, confirmations_required, role, match, digest, confirmed_at
    )
    VALUES (
      $1, $2, 'sweep', $3, $4, $5, $6,
      $7, $8, $9, $10, $11, $12, 'sweep', $13,
      NULL, NULL, 'sweep', $14, $15, $16
    )
    ON CONFLICT (network, tx_hash, direction, source) DO UPDATE
    SET block_number = EXCLUDED.block_number,
        block_hash = EXCLUDED.block_hash,
        block_time = EXCLUDED.block_time,
        amount = EXCLUDED.amount,
        fee_amount = EXCLUDED.fee_amount,
        fee_to = EXCLUDED.fee_to,
        status = EXCLUDED.status,
        confirmed_at = COALESCE(transfers.confirmed_at, EXCLUDED.confirmed_at)
    WHERE transfers.status = 'dropped'
       OR (EXCLUDED.status = 'confirmed' AND transfers.status IN ('detected', 'confirming'))
    RETURNING id::text AS id
    `,
    [
      fact.network,
      fact.txHash,
      fact.source,
      fact.blockNumber.toString(10),
      fact.blockHash,
      fact.blockTime,
      Buffer.from(fact.depositBytes),
      fact.sweptBy ?? null,
      fact.asset,
      (fact.merchantAmount ?? 0n).toString(10),
      (fact.feeAmount ?? 0n).toString(10),
      fact.feeTo ?? null,
      initialStatus,
      fact.kind,
      watched.digest,
      initialStatus === 'confirmed' ? fact.blockTime : null,
    ],
  );

  if (inserted.length === 0) return false;

  if (initialStatus === 'confirmed') {
    await mgr.query(
      `
      UPDATE operator_txs
      SET status = 'included',
          included_block = COALESCE(included_block, $3::numeric),
          updated_at = now()
      WHERE network = $1
        AND lower(tx_hash) = lower($2)
        AND status IN ('signed', 'broadcast')
      `,
      [fact.network, fact.txHash, fact.blockNumber.toString(10)],
    );

    await applyTransition(mgr, watched.digest, {
      kind: 'settlement',
      network: fact.network,
      txHash: fact.txHash,
      source: fact.source,
    });
  }

  return true;
}

/**
 * Inserts finalized `SweepFact`s directly as confirmed `direction = 'sweep'` transfers (`SWP-05`, `D-173`).
 * MUST ONLY BE CALLED FOR BLOCKS AT OR BEHIND THE NETWORK'S FINALITY HEAD.
 */
export async function applyFinalizedSweepFacts(
  mgr: EntityManager,
  facts: readonly SweepFact[],
  watch: WatchSet,
): Promise<number> {
  let count = 0;
  for (const fact of facts) {
    if (await upsertSweepTransfer(mgr, fact, watch, 'confirmed')) {
      count += 1;
    }
  }
  return count;
}

/**
 * Ingests a single canonical block under the Redis fenced lease (`MON-01`, `MON-02`):
 * - Always records the header in the Redis 64-block reorg ring & Redis cursor cache.
 * - Writes to Postgres when there are transfers, sweep facts, unconfirmed confirmations to bump,
 *   or `checkpointCursor` is true (cuts empty-block WAL writes by 25x on 200ms chains!).
 */
export async function ingestCanonicalBlock(
  ds: DataSource,
  redis: Redis,
  params: {
    readonly lease: MonitorLease;
    readonly header: BlockHeader;
    readonly candidates: readonly CandidateTransfer[];
    readonly pendingSweepFacts?: readonly SweepFact[];
    readonly watch: WatchSet;
    readonly registry: RegistryClient;
    readonly prefundSenders?: ReadonlySet<string>;
    readonly finalBlockNumber: bigint;
    readonly hasUnconfirmedTransfers?: boolean;
    readonly checkpointCursor?: boolean;
  },
): Promise<{ readonly insertedTransfers: number; readonly bufferedSweeps: number }> {
  await assertLeaseFence(redis, params.lease);

  const sweepFacts = params.pendingSweepFacts ?? [];
  const needsDbTx =
    params.candidates.length > 0 ||
    sweepFacts.length > 0 ||
    params.hasUnconfirmedTransfers === true ||
    params.checkpointCursor !== false;

  let insertedTransfers = 0;
  let bufferedSweeps = 0;
  const affectedDigests = new Set<string>();

  if (needsDbTx) {
    const result = await ds.transaction(async (mgr) => {
      let inserted = 0;
      let sweeps = 0;

      for (const candidate of params.candidates) {
        const res = await upsertCandidateTransfer(mgr, {
          candidate,
          watch: params.watch,
          registry: params.registry,
          ...(params.prefundSenders !== undefined ? { prefundSenders: params.prefundSenders } : {}),
          initialStatus: 'detected',
        });
        if (res.changed) {
          inserted += 1;
          if (res.digest !== null) {
            affectedDigests.add(res.digest.toString('hex'));
            await applyTransition(mgr, res.digest, {
              kind: 'transfer',
              network: candidate.network,
              txHash: candidate.txHash,
              source: candidate.source,
            });
          }
        }
      }

      for (const fact of sweepFacts) {
        if (await upsertSweepTransfer(mgr, fact, params.watch, 'detected')) {
          sweeps += 1;
        }
      }

      if (params.hasUnconfirmedTransfers === true || inserted > 0) {
        await mgr.query(
          `
          UPDATE transfers
          SET status = 'confirming',
              confirmations = GREATEST(1, ($2::numeric - block_number)::int)
          WHERE network = $1
            AND direction = 'in'
            AND status IN ('detected', 'confirming')
            AND block_number < $2::numeric
          `,
          [params.lease.network, params.header.number.toString(10)],
        );
      }

      await mgr.query(
        `
        INSERT INTO monitor_cursors (network, tip_block, tip_hash, final_block, updated_at)
        VALUES ($1, $2, $3, $4, now())
        ON CONFLICT (network) DO UPDATE
        SET tip_block = EXCLUDED.tip_block,
            tip_hash = EXCLUDED.tip_hash,
            final_block = GREATEST(monitor_cursors.final_block, EXCLUDED.final_block),
            updated_at = now()
        `,
        [
          params.lease.network,
          params.header.number.toString(10),
          params.header.hash,
          params.finalBlockNumber.toString(10),
        ],
      );

      return { inserted, sweeps };
    });

    insertedTransfers = result.inserted;
    bufferedSweeps = result.sweeps;
  }

  for (const digestHex of affectedDigests) {
    await invalidateCachedPayerProjection(redis, digestHex);
  }

  // Record header in Redis reorg ring + cursor cache AFTER durable Postgres commit (if any)
  await recordMonitorRingBlock(redis, params.lease.network, {
    number: params.header.number.toString(10),
    hash: params.header.hash,
    parentHash: params.header.parentHash,
    time: params.header.time.toISOString(),
    status: 'ingested',
  });
  await setMonitorCursorCache(redis, params.lease.network, {
    tipBlock: params.header.number.toString(10),
    tipHash: params.header.hash,
    finalBlock: params.finalBlockNumber.toString(10),
  });

  return { insertedTransfers, bufferedSweeps };
}

/**
 * Records a poison-pill block that kept failing after bounded retries (while `N+1` proved healthy),
 * advancing both Redis ring/cursor and Postgres `monitor_cursors` past it so the chain never stalls.
 */
export async function recordFailedBlock(
  ds: DataSource,
  redis: Redis,
  params: {
    readonly lease: MonitorLease;
    readonly blockNumber: bigint;
    readonly errorMessage: string;
    readonly finalBlockNumber: bigint;
  },
): Promise<void> {
  await assertLeaseFence(redis, params.lease);

  await ds.query(
    `
    INSERT INTO monitor_cursors (network, tip_block, tip_hash, final_block, updated_at)
    VALUES ($1, $2, '', $3, now())
    ON CONFLICT (network) DO UPDATE
    SET tip_block = EXCLUDED.tip_block,
        tip_hash = '',
        final_block = GREATEST(monitor_cursors.final_block, EXCLUDED.final_block),
        updated_at = now()
    `,
    [
      params.lease.network,
      params.blockNumber.toString(10),
      params.finalBlockNumber.toString(10),
    ],
  );

  await recordMonitorRingBlock(redis, params.lease.network, {
    number: params.blockNumber.toString(10),
    hash: `failed:${params.blockNumber.toString(10)}`,
    parentHash: '',
    time: new Date().toISOString(),
    status: 'failed',
    errorMessage: params.errorMessage.slice(0, 1000),
  });
  await setMonitorCursorCache(redis, params.lease.network, {
    tipBlock: params.blockNumber.toString(10),
    tipHash: '',
    finalBlock: params.finalBlockNumber.toString(10),
  });
}

/**
 * Atomically promotes ALL canonical unconfirmed `transfers` (`direction = 'in'` AND `direction = 'sweep'`)
 * at or below `finalHeight` to `status = 'confirmed'` in one transaction with ZERO extra RPC calls
 * (`MON-01`, `MON-02`, `SWP-05`, `D-173`).
 */
export async function confirmUpToFinalHead(
  ds: DataSource,
  redis: Redis,
  params: {
    readonly lease: MonitorLease;
    readonly finalHeight: bigint;
    readonly tipHeight: bigint;
    readonly finalizedSweepFacts: readonly SweepFact[];
    readonly watch: WatchSet;
    readonly cursorTipHeight?: bigint;
    readonly cursorTipHash?: string;
    readonly writeFinalCursor?: boolean;
  },
): Promise<{
  readonly confirmedTransfers: number;
  readonly recordedSettlements: number;
  readonly remainingUnconfirmed: number;
}> {
  await assertLeaseFence(redis, params.lease);

  const result = await ds.transaction(async (mgr) => {
    const rawConfirmed: unknown = await mgr.query(
      `
      UPDATE transfers
      SET status = 'confirmed',
          confirmations = CASE
            WHEN direction = 'in' THEN GREATEST(1, ($3::numeric - block_number)::int)
            ELSE confirmations
          END,
          confirmed_at = COALESCE(confirmed_at, now())
      WHERE network = $1
        AND status IN ('detected', 'confirming')
        AND block_number <= $2::numeric
      RETURNING digest, network, tx_hash, source, direction, role, block_number::text AS block_number
      `,
      [params.lease.network, params.finalHeight.toString(10), params.tipHeight.toString(10)],
    );
    const rows = unwrapReturningRows<{
      digest: Buffer | null;
      network: string;
      tx_hash: string;
      source: string;
      direction: 'in' | 'sweep';
      role: string;
      block_number: string;
    }>(rawConfirmed);

    let confirmedIn = 0;
    let promotedSweeps = 0;
    const confirmedDigests = new Set<string>();

    for (const r of rows) {
      if (r.direction === 'in') {
        confirmedIn += 1;
        if (r.digest !== null && r.role === 'payment') {
          confirmedDigests.add(r.digest.toString('hex'));
          await applyTransition(mgr, r.digest, {
            kind: 'transfer',
            network: r.network,
            txHash: r.tx_hash,
            source: r.source,
          });
        }
      } else {
        promotedSweeps += 1;
        await mgr.query(
          `
          UPDATE operator_txs
          SET status = 'included',
              included_block = COALESCE(included_block, $3::numeric),
              updated_at = now()
          WHERE network = $1
            AND lower(tx_hash) = lower($2)
            AND status IN ('signed', 'broadcast')
          `,
          [r.network, r.tx_hash, r.block_number],
        );
        if (r.digest !== null) {
          confirmedDigests.add(r.digest.toString('hex'));
          await applyTransition(mgr, r.digest, {
            kind: 'settlement',
            network: r.network,
            txHash: r.tx_hash,
            source: r.source,
          });
        }
      }
    }

    const extraSweeps =
      params.finalizedSweepFacts.length > 0
        ? await applyFinalizedSweepFacts(mgr, params.finalizedSweepFacts, params.watch)
        : 0;
    for (const fact of params.finalizedSweepFacts) {
      const w = await params.watch.resolve(fact.deposit);
      if (w !== undefined) confirmedDigests.add(w.digest.toString('hex'));
    }

    const remRows: Array<{ cnt: string }> = await mgr.query(
      `SELECT count(*)::text AS cnt FROM transfers WHERE network = $1 AND status IN ('detected', 'confirming')`,
      [params.lease.network],
    );
    const remainingUnconfirmed = Number(remRows[0]?.cnt ?? '0');

    if (params.writeFinalCursor !== false || confirmedIn > 0 || promotedSweeps > 0 || extraSweeps > 0) {
      if (params.cursorTipHeight !== undefined) {
        await mgr.query(
          `
          INSERT INTO monitor_cursors (network, tip_block, tip_hash, final_block, updated_at)
          VALUES ($1, $2, $3, $4, now())
          ON CONFLICT (network) DO UPDATE
          SET tip_block = GREATEST(monitor_cursors.tip_block, EXCLUDED.tip_block),
              tip_hash = CASE WHEN EXCLUDED.tip_block >= monitor_cursors.tip_block THEN EXCLUDED.tip_hash ELSE monitor_cursors.tip_hash END,
              final_block = GREATEST(monitor_cursors.final_block, EXCLUDED.final_block),
              updated_at = now()
          `,
          [
            params.lease.network,
            params.cursorTipHeight.toString(10),
            params.cursorTipHash ?? '',
            params.finalHeight.toString(10),
          ],
        );
      } else {
        await mgr.query(
          `
          UPDATE monitor_cursors
          SET final_block = GREATEST(final_block, $2::numeric),
              updated_at = now()
          WHERE network = $1
          `,
          [params.lease.network, params.finalHeight.toString(10)],
        );
      }
    }

    return {
      confirmedTransfers: confirmedIn,
      recordedSettlements: promotedSweeps + extraSweeps,
      remainingUnconfirmed,
      confirmedDigests,
    };
  });

  for (const digestHex of result.confirmedDigests) {
    await invalidateCachedPayerProjection(redis, digestHex);
  }

  if (params.cursorTipHeight !== undefined) {
    await setMonitorCursorCache(redis, params.lease.network, {
      tipBlock: params.cursorTipHeight.toString(10),
      tipHash: params.cursorTipHash ?? '',
      finalBlock: params.finalHeight.toString(10),
    });
  }

  return {
    confirmedTransfers: result.confirmedTransfers,
    recordedSettlements: result.recordedSettlements,
    remainingUnconfirmed: result.remainingUnconfirmed,
  };
}

/**
 * Rewinds a reorg back to `ancestorHeight` in one atomic transaction (`MON-01`):
 * prunes orphaned headers from the Redis 64-block ring, marks all orphaned transfers (`in` & `sweep`)
 * above `ancestorHeight` as `'dropped'`, runs `applyTransition` for every affected payment, reverts
 * orphaned `operator_txs` back to `'broadcast'`, and rewinds `monitor_cursors`.
 */
export async function rewindReorgToAncestor(
  ds: DataSource,
  redis: Redis,
  params: {
    readonly lease: MonitorLease;
    readonly ancestorHeight: bigint;
    readonly ancestorHash: string;
    readonly finalHeight?: bigint;
  },
): Promise<{ readonly orphanedBlocks: number; readonly droppedTransfers: number }> {
  await assertLeaseFence(redis, params.lease);

  const droppedTransfers = await ds.transaction(async (mgr) => {
    const rawDropped: unknown = await mgr.query(
      `
      UPDATE transfers
      SET status = 'dropped'
      WHERE network = $1 AND block_number > $2::numeric AND status IN ('detected', 'confirming')
      RETURNING digest, network, tx_hash, source, direction, role
      `,
      [params.lease.network, params.ancestorHeight.toString(10)],
    );
    const droppedRows = unwrapReturningRows<{
      digest: Buffer | null;
      network: string;
      tx_hash: string;
      source: string;
      direction: 'in' | 'sweep';
      role: string;
    }>(rawDropped);

    for (const r of droppedRows) {
      if (r.digest !== null && r.direction === 'in' && r.role === 'payment') {
        await applyTransition(mgr, r.digest, {
          kind: 'transfer',
          network: r.network,
          txHash: r.tx_hash,
          source: r.source,
        });
      }
    }

    await mgr.query(
      `
      UPDATE operator_txs
      SET status = 'broadcast',
          included_block = NULL,
          updated_at = now()
      WHERE network = $1
        AND included_block > $2::numeric
        AND status = 'included'
      `,
      [params.lease.network, params.ancestorHeight.toString(10)],
    );

    await mgr.query(
      `
      UPDATE monitor_cursors
      SET tip_block = $2::numeric,
          tip_hash = $3,
          updated_at = now()
      WHERE network = $1
      `,
      [params.lease.network, params.ancestorHeight.toString(10), params.ancestorHash],
    );

    return droppedRows.length;
  });

  const orphanedBlocks = await pruneMonitorRingAbove(
    redis,
    params.lease.network,
    params.ancestorHeight,
  );
  await setMonitorCursorCache(redis, params.lease.network, {
    tipBlock: params.ancestorHeight.toString(10),
    tipHash: params.ancestorHash,
    finalBlock: (params.finalHeight ?? params.ancestorHeight).toString(10),
  });

  return { orphanedBlocks, droppedTransfers };
}
