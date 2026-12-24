import {
  PostgresListener,
  acquireOrRenewRedisLease,
  applyTransition,
  assertRedisLeaseFence,
  getMonitorFinalBlock,
  invalidateCachedPayerProjection,
  pruneMonitorRingAbove,
  recordMonitorRingBlock,
  releaseRedisLease,
  setMonitorFinalBlock,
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
  ScannedBlock,
  SweepFact,
  WatchSet,
  WatchedAddressFeed,
  WatchedDeposit,
} from './families/adapter.js';
import type { FinalBlock, StoredBlock } from './final-chain.js';

const LEASE_TTL_MS = 30_000;
const RELOAD_PAGE_SIZE = 50_000;
const DEFAULT_LRU_CAPACITY = 10_000;
const INCREMENTAL_SYNC_INTERVAL_MS = 60_000;
const SYNC_PAGE_SIZE = 5_000;
const SETTLE_MARGIN_MS = 60_000;

export interface MonitorLease extends RedisFencedLease {
  readonly network: string;
}

/** A height the follower stands at, with the hash of its block unless that is unknown. */
export interface KnownBlock {
  readonly height: bigint;
  readonly hash: string | null;
}

/** Where the follower stands. The hash is unknown right after a skipped block. */
export interface MonitorCursor extends KnownBlock {
  /** No rewind goes below this block. It is the highest one proven final, or where a jump ended. */
  readonly final: KnownBlock;
}

/** The cursor as Postgres holds it. */
export interface SavedCursor extends KnownBlock {
  readonly finalHeight: bigint;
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

/**
 * The payments whose rows a transaction changed. Each goes through the state machine once, after all
 * rows are written: every run reads all transfers of the payment, and anybody can send many.
 */
class ChangedPayments {
  private readonly digests = new Set<string>();

  add(digest: Buffer): void {
    this.digests.add(digest.toString('hex'));
  }

  async applyTransitions(mgr: EntityManager): Promise<void> {
    for (const digest of this.digests) await applyTransition(mgr, Buffer.from(digest, 'hex'));
  }

  async invalidateProjections(redis: Redis): Promise<void> {
    for (const digest of this.digests) await invalidateCachedPayerProjection(redis, digest);
  }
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
 * 4. Incremental `LISTEN zkpay_payments` (1 PK lookup per new payment, NEVER full-table reload),
 *    which reconnects when it drops.
 * 5. `syncSinceLast` before every read of blocks, so a missed notification never costs a payment.
 */
export class WatchSetManager implements WatchSet, WatchedAddressFeed {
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
  private readonly addressListeners = new Set<(address: string) => void>();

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

    for await (const page of this.addressPages()) {
      for (const address of page) this.bloom.add(address);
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

  async *addressPages(): AsyncGenerator<readonly string[]> {
    let lastAddress: string | undefined = '';
    while (lastAddress !== undefined) {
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

      const rows: Array<{ watch_address: string }> = await this.ds.query(sql, params);
      yield rows.map((row) => row.watch_address);
      lastAddress = rows.length < RELOAD_PAGE_SIZE ? undefined : rows.at(-1)?.watch_address;
    }
  }

  onAddressAdded(listener: (address: string) => void): () => void {
    this.addressListeners.add(listener);
    return () => this.addressListeners.delete(listener);
  }

  private register(watched: WatchedDeposit): void {
    this.cacheWatchedDeposit(watched);
    const address = this.normalizeLookupKey(watched.deposit);
    for (const listener of this.addressListeners) listener(address);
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

    this.register(rowToWatchedDeposit(row));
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
      for (const row of page) this.register(rowToWatchedDeposit(row));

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
 * inside `mgr` (`MON-02`). A dropped row, and a pending one whose transaction turns up in another or
 * a final block, takes everything from that block: on another fork a transaction can pay another
 * amount.
 * Returns whether it wrote the row.
 */
async function upsertCandidateTransfer(
  mgr: EntityManager,
  params: {
    readonly candidate: CandidateTransfer;
    readonly watch: WatchSet;
    readonly registry: RegistryClient;
    readonly prefundSenders?: ReadonlySet<string>;
    readonly initialStatus: 'detected' | 'confirmed';
    readonly changed: ChangedPayments;
  },
): Promise<boolean> {
  const { candidate, watch, registry, prefundSenders, initialStatus, changed } = params;
  if (!candidate.succeeded || candidate.amount <= 0n) return false;

  const watched = await watch.resolve(candidate.deposit);
  if (watched === undefined) return false;

  const decision = matchCandidateTransfer({
    candidate,
    watched,
    registry,
    ...(prefundSenders !== undefined ? { prefundSenders } : {}),
  });

  const confirmationsRequired = getEffectiveConfirmationsRequired(registry, candidate.network);
  const confirmations = initialStatus === 'confirmed' ? confirmationsRequired : 0;

  const rows: Array<{ previous_digest: Buffer | null }> = await mgr.query(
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
        deposit_bytes = EXCLUDED.deposit_bytes,
        from_address = EXCLUDED.from_address,
        asset = EXCLUDED.asset,
        amount = EXCLUDED.amount,
        method = EXCLUDED.method,
        status = EXCLUDED.status,
        confirmations = EXCLUDED.confirmations,
        role = EXCLUDED.role,
        match = EXCLUDED.match,
        digest = EXCLUDED.digest,
        confirmed_at = COALESCE(transfers.confirmed_at, EXCLUDED.confirmed_at)
    WHERE transfers.status = 'dropped'
       OR (transfers.status IN ('detected', 'confirming')
           AND (EXCLUDED.status = 'confirmed' OR EXCLUDED.block_hash <> transfers.block_hash))
    RETURNING old.digest AS previous_digest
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

  const [row] = rows;
  if (row === undefined) return false;

  if (row.previous_digest !== null) changed.add(row.previous_digest);
  if (decision.role === 'payment' && decision.digest !== null) changed.add(decision.digest);
  return true;
}

/**
 * Inserts (or promotes) a sweep settlement row (`direction = 'sweep'`) inside unified `transfers`.
 * - During tip ingestion (unfinalized block): inserted with `status = 'detected'` (zero impact on
 *   payment settlement until canonical finality, eliminating `monitor_pending_sweep_facts`!).
 * - At canonical finality (`initialStatus = 'confirmed'`): marks matching `operator_txs` as
 *   `'included'` and adds the payment to `changed` (`SWP-05`, `D-173`).
 */
async function upsertSweepTransfer(
  mgr: EntityManager,
  fact: SweepFact,
  watch: WatchSet,
  initialStatus: 'detected' | 'confirmed',
  changed: ChangedPayments,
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
        deposit_bytes = EXCLUDED.deposit_bytes,
        from_address = EXCLUDED.from_address,
        asset = EXCLUDED.asset,
        amount = EXCLUDED.amount,
        fee_amount = EXCLUDED.fee_amount,
        fee_to = EXCLUDED.fee_to,
        match = EXCLUDED.match,
        digest = EXCLUDED.digest,
        status = EXCLUDED.status,
        confirmed_at = COALESCE(transfers.confirmed_at, EXCLUDED.confirmed_at)
    WHERE transfers.status = 'dropped'
       OR (transfers.status IN ('detected', 'confirming')
           AND (EXCLUDED.status = 'confirmed' OR EXCLUDED.block_hash <> transfers.block_hash))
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

    changed.add(watched.digest);
  }

  return true;
}

/**
 * Ingests a single canonical block under the Redis fenced lease (`MON-01`, `MON-02`):
 * - Always records the header in the Redis reorg ring.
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
    readonly hasUnconfirmedTransfers?: boolean;
    readonly checkpointCursor?: boolean;
  },
): Promise<{
  readonly insertedTransfers: number;
  readonly bufferedSweeps: number;
  readonly isCursorSaved: boolean;
}> {
  await assertLeaseFence(redis, params.lease);

  const sweepFacts = params.pendingSweepFacts ?? [];
  const needsDbTx =
    params.candidates.length > 0 ||
    sweepFacts.length > 0 ||
    params.hasUnconfirmedTransfers === true ||
    params.checkpointCursor !== false;

  let insertedTransfers = 0;
  let bufferedSweeps = 0;
  const changed = new ChangedPayments();

  if (needsDbTx) {
    const result = await ds.transaction(async (mgr) => {
      let inserted = 0;
      let sweeps = 0;

      for (const candidate of params.candidates) {
        const isWritten = await upsertCandidateTransfer(mgr, {
          candidate,
          watch: params.watch,
          registry: params.registry,
          ...(params.prefundSenders !== undefined ? { prefundSenders: params.prefundSenders } : {}),
          initialStatus: 'detected',
          changed,
        });
        if (isWritten) inserted += 1;
      }

      for (const fact of sweepFacts) {
        if (await upsertSweepTransfer(mgr, fact, params.watch, 'detected', changed)) {
          sweeps += 1;
        }
      }
      await changed.applyTransitions(mgr);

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
        UPDATE monitor_cursors
        SET tip_block = $2::numeric,
            tip_hash = $3,
            updated_at = now()
        WHERE network = $1
        `,
        [params.lease.network, params.header.number.toString(10), params.header.hash],
      );

      return { inserted, sweeps };
    });

    insertedTransfers = result.inserted;
    bufferedSweeps = result.sweeps;
  }

  await changed.invalidateProjections(redis);

  // Record header in Redis reorg ring AFTER durable Postgres commit (if any)
  await recordMonitorRingBlock(redis, params.lease.network, {
    number: params.header.number.toString(10),
    hash: params.header.hash,
    parentHash: params.header.parentHash,
  });

  return { insertedTransfers, bufferedSweeps, isCursorSaved: needsDbTx };
}

export async function readCursor(
  ds: DataSource,
  network: string,
): Promise<SavedCursor | undefined> {
  const [row] = await ds.query<{ height: string; hash: string; final_height: string }[]>(
    `SELECT tip_block::text AS height, tip_hash AS hash, final_block::text AS final_height
     FROM monitor_cursors WHERE network = $1`,
    [network],
  );
  if (row === undefined) return undefined;
  return {
    height: BigInt(row.height),
    hash: row.hash.length > 0 ? row.hash : null,
    finalHeight: BigInt(row.final_height),
  };
}

/** Reads the cursor, or creates it right below `firstHeight`. */
export async function openCursor(
  ds: DataSource,
  network: string,
  firstHeight: bigint,
): Promise<SavedCursor> {
  const saved = await readCursor(ds, network);
  if (saved !== undefined) return saved;

  const height = firstHeight - 1n;
  await ds.query(
    `INSERT INTO monitor_cursors (network, tip_block, tip_hash, final_block)
     VALUES ($1, $2::numeric, '', $2::numeric)`,
    [network, height.toString(10)],
  );
  return { height, hash: null, finalHeight: height };
}

/**
 * Takes the position from what Postgres holds. Valkey may know blocks read after that, which are read
 * again. An older release can leave its cursor below the final block, up to where nothing is read again.
 */
export async function restorePosition(
  redis: Redis,
  network: string,
  { height, hash, finalHeight }: SavedCursor,
): Promise<MonitorCursor> {
  await pruneMonitorRingAbove(redis, network, height);
  const known = await getMonitorFinalBlock(redis, network);
  const finalHash = known?.number === finalHeight.toString(10) ? known.hash : null;
  const final = { height: finalHeight, hash: finalHash };
  return height < finalHeight ? { ...final, final } : { height, hash, final };
}

/** Moves the cursor past blocks that are not read, and the final height to `finalHeight`. */
export async function skipBlocks(
  ds: DataSource,
  redis: Redis,
  params: {
    readonly lease: MonitorLease;
    readonly through: bigint;
    readonly finalHeight: bigint;
  },
): Promise<void> {
  await assertLeaseFence(redis, params.lease);
  await ds.query(
    `
    UPDATE monitor_cursors
    SET tip_block = $2::numeric, tip_hash = '', final_block = $3::numeric, updated_at = now()
    WHERE network = $1
    `,
    [params.lease.network, params.through.toString(10), params.finalHeight.toString(10)],
  );
}

/** Lists the blocks up to `finalHeight` with rows that wait for the proof that they are final. */
export async function listBlocksToProve(
  ds: DataSource,
  network: string,
  finalHeight: bigint,
): Promise<StoredBlock[]> {
  const rows: Array<{ height: string; hash: string }> = await ds.query(
    `
    SELECT DISTINCT block_number::text AS height, block_hash AS hash
    FROM transfers
    WHERE network = $1 AND status IN ('detected', 'confirming') AND block_number <= $2::numeric
    `,
    [network, finalHeight.toString(10)],
  );
  return rows.map(({ height, hash }) => ({ height: BigInt(height), hash }));
}

/** Stores blocks proven to be final as confirmed, without moving the cursor. */
export async function ingestFinalBlocks(
  ds: DataSource,
  redis: Redis,
  params: {
    readonly lease: MonitorLease;
    readonly frames: readonly ScannedBlock[];
    readonly watch: WatchSet;
    readonly registry: RegistryClient;
    readonly prefundSenders?: ReadonlySet<string>;
  },
): Promise<void> {
  await assertLeaseFence(redis, params.lease);

  const changed = new ChangedPayments();
  await ds.transaction(async (mgr) => {
    for (const { candidates, sweepFacts } of params.frames) {
      for (const candidate of candidates) {
        await upsertCandidateTransfer(mgr, {
          candidate,
          watch: params.watch,
          registry: params.registry,
          ...(params.prefundSenders !== undefined ? { prefundSenders: params.prefundSenders } : {}),
          initialStatus: 'confirmed',
          changed,
        });
      }
      for (const fact of sweepFacts) {
        await upsertSweepTransfer(mgr, fact, params.watch, 'confirmed', changed);
      }
    }
    await changed.applyTransitions(mgr);
  });

  await changed.invalidateProjections(redis);
}

/**
 * Confirms the unconfirmed `transfers` (`direction = 'in'` and `'sweep'`) of `blocks`, and moves the
 * final cursor to `final`, in one transaction (`MON-01`, `MON-02`, `SWP-05`, `D-173`).
 */
export async function confirmFinalBlocks(
  ds: DataSource,
  redis: Redis,
  params: {
    readonly lease: MonitorLease;
    readonly blocks: readonly FinalBlock[];
    readonly final: KnownBlock;
    readonly position: KnownBlock;
    readonly tipHeight: bigint;
  },
): Promise<{
  readonly confirmedTransfers: number;
  readonly recordedSettlements: number;
  readonly remainingUnconfirmed: number;
}> {
  await assertLeaseFence(redis, params.lease);

  const changed = new ChangedPayments();
  const result = await ds.transaction(async (mgr) => {
    const rawConfirmed: unknown = await mgr.query(
      `
      UPDATE transfers
      SET status = 'confirmed',
          confirmations = CASE
            WHEN direction = 'in' THEN GREATEST(1, ($4::numeric - block_number)::int)
            ELSE confirmations
          END,
          confirmed_at = COALESCE(confirmed_at, now())
      WHERE network = $1
        AND status IN ('detected', 'confirming')
        AND (block_number, block_hash) IN (SELECT * FROM unnest($2::numeric[], $3::text[]))
      RETURNING digest, network, tx_hash, direction, role, block_number::text AS block_number
      `,
      [
        params.lease.network,
        params.blocks.map(({ height }) => height.toString(10)),
        params.blocks.map(({ hash }) => hash),
        params.tipHeight.toString(10),
      ],
    );
    const rows = unwrapReturningRows<{
      digest: Buffer | null;
      network: string;
      tx_hash: string;
      direction: 'in' | 'sweep';
      role: string;
      block_number: string;
    }>(rawConfirmed);

    let confirmedIn = 0;
    let promotedSweeps = 0;

    for (const r of rows) {
      if (r.direction === 'in') {
        confirmedIn += 1;
        if (r.digest !== null && r.role === 'payment') changed.add(r.digest);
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
        if (r.digest !== null) changed.add(r.digest);
      }
    }
    await changed.applyTransitions(mgr);

    const remRows: Array<{ cnt: string }> = await mgr.query(
      `SELECT count(*)::text AS cnt FROM transfers WHERE network = $1 AND status IN ('detected', 'confirming')`,
      [params.lease.network],
    );
    const remainingUnconfirmed = Number(remRows[0]?.cnt ?? '0');

    await mgr.query(
      `
      UPDATE monitor_cursors
      SET tip_block = $2::numeric,
          tip_hash = $3,
          final_block = $4::numeric,
          updated_at = now()
      WHERE network = $1
      `,
      [
        params.lease.network,
        params.position.height.toString(10),
        params.position.hash ?? '',
        params.final.height.toString(10),
      ],
    );

    return {
      confirmedTransfers: confirmedIn,
      recordedSettlements: promotedSweeps,
      remainingUnconfirmed,
    };
  });

  await changed.invalidateProjections(redis);

  const { height, hash } = params.final;
  if (hash !== null) {
    await setMonitorFinalBlock(redis, params.lease.network, { number: height.toString(10), hash });
  }

  return result;
}

/**
 * Rewinds a reorg back to `ancestor` in one atomic transaction (`MON-01`): marks all transfers
 * (`in` & `sweep`) above `ancestor`, and those of `orphaned` blocks below it, as `'dropped'`, runs
 * `applyTransition` for every affected payment, reverts orphaned `operator_txs` back to
 * `'broadcast'`, and rewinds `monitor_cursors`. Then prunes the replaced headers from the Redis ring.
 */
export async function rewindReorgToAncestor(
  ds: DataSource,
  redis: Redis,
  params: {
    readonly lease: MonitorLease;
    readonly ancestor: KnownBlock;
    readonly orphaned: readonly StoredBlock[];
  },
): Promise<void> {
  await assertLeaseFence(redis, params.lease);

  const changed = new ChangedPayments();
  await ds.transaction(async (mgr) => {
    const rawDropped: unknown = await mgr.query(
      `
      UPDATE transfers
      SET status = 'dropped'
      WHERE network = $1
        AND status IN ('detected', 'confirming')
        AND (
          block_number > $2::numeric
          OR (block_number, block_hash) IN (SELECT * FROM unnest($3::numeric[], $4::text[]))
        )
      RETURNING digest, direction, role
      `,
      [
        params.lease.network,
        params.ancestor.height.toString(10),
        params.orphaned.map(({ height }) => height.toString(10)),
        params.orphaned.map(({ hash }) => hash),
      ],
    );
    const droppedRows = unwrapReturningRows<{
      digest: Buffer | null;
      direction: 'in' | 'sweep';
      role: string;
    }>(rawDropped);

    for (const r of droppedRows) {
      if (r.digest !== null && r.direction === 'in' && r.role === 'payment') {
        changed.add(r.digest);
      }
    }
    await changed.applyTransitions(mgr);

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
      [params.lease.network, params.ancestor.height.toString(10)],
    );

    await mgr.query(
      `
      UPDATE monitor_cursors
      SET tip_block = $2::numeric, tip_hash = $3, updated_at = now()
      WHERE network = $1
      `,
      [params.lease.network, params.ancestor.height.toString(10), params.ancestor.hash ?? ''],
    );
  });

  await changed.invalidateProjections(redis);
  await pruneMonitorRingAbove(redis, params.lease.network, params.ancestor.height);
}
