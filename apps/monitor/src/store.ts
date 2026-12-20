import { applyTransition, unwrapReturningRows } from '@app/db';
import type { RegistryClient } from '@zkpay/registry';
import { Client as PgClient } from 'pg';
import type { DataSource, EntityManager } from 'typeorm';
import type {
  BlockHeader,
  CandidateTransfer,
  SweepFact,
  WatchSet,
  WatchedAccountEntry,
  WatchedDeposit,
} from './families/adapter.js';

const LEASE_TTL_SECONDS = 30;

export interface MonitorLease {
  readonly network: string;
  readonly holder: string;
  readonly fence: bigint;
}

/**
 * Acquires or renews a fenced single-writer lease on `monitor_leases` (`MON-01`).
 * Returns the active lease with its monotonic `fence`, or `null` if another live holder owns it.
 */
export async function acquireOrRenewMonitorLease(
  ds: DataSource,
  network: string,
  holder: string,
  ttlSeconds = LEASE_TTL_SECONDS,
): Promise<MonitorLease | null> {
  const rows: Array<{ fence: string; holder: string }> = await ds.query(
    `
    INSERT INTO monitor_leases (network, holder, fence, expires_at)
    VALUES ($1, $2, 1, now() + ($3 || ' seconds')::interval)
    ON CONFLICT (network) DO UPDATE
    SET holder = CASE
          WHEN monitor_leases.holder = EXCLUDED.holder OR monitor_leases.expires_at < now()
          THEN EXCLUDED.holder
          ELSE monitor_leases.holder
        END,
        fence = CASE
          WHEN monitor_leases.holder = EXCLUDED.holder THEN monitor_leases.fence
          WHEN monitor_leases.expires_at < now() THEN monitor_leases.fence + 1
          ELSE monitor_leases.fence
        END,
        expires_at = CASE
          WHEN monitor_leases.holder = EXCLUDED.holder OR monitor_leases.expires_at < now()
          THEN EXCLUDED.expires_at
          ELSE monitor_leases.expires_at
        END
    RETURNING fence::text AS fence, holder
    `,
    [network, holder, String(ttlSeconds)],
  );

  const row = rows[0];
  if (row === undefined || row.holder !== holder) {
    return null;
  }
  return { network, holder, fence: BigInt(row.fence) };
}

export async function assertLeaseFence(
  mgr: EntityManager,
  lease: MonitorLease,
): Promise<void> {
  const rows: Array<{ ok: number }> = await mgr.query(
    `
    SELECT 1 AS ok
    FROM monitor_leases
    WHERE network = $1 AND holder = $2 AND fence = $3 AND expires_at >= now()
    FOR SHARE
    `,
    [lease.network, lease.holder, lease.fence.toString(10)],
  );
  if (rows.length === 0) {
    throw new Error(
      `Monitor lease fence lost for ${lease.network} (holder=${lease.holder}, fence=${lease.fence.toString(10)})`,
    );
  }
}

export async function releaseMonitorLease(
  ds: DataSource,
  lease: MonitorLease,
): Promise<void> {
  await ds
    .query(
      `DELETE FROM monitor_leases WHERE network = $1 AND holder = $2 AND fence = $3`,
      [lease.network, lease.holder, lease.fence.toString(10)],
    )
    .catch(() => {});
}

/**
 * In-memory `WatchSet` backed by Postgres `watched_deposits` + live `LISTEN watched_deposits`
 * (`MON-02`, `MON-05`). For `eip155`, one shared watch set across all EVM chains enables
 * automatic wrong-network detection (`D-32`, `MON-05`).
 */
export class WatchSetManager implements WatchSet {
  private readonly ds: DataSource;
  private readonly family: string;
  private readonly networkFilter: string | undefined;
  private readonly byAddress = new Map<string, WatchedDeposit>();
  private readonly byDigest = new Map<string, WatchedDeposit>();
  private listenClient: PgClient | undefined;

  constructor(options: {
    readonly dataSource: DataSource;
    readonly family: string;
    /** Omit for `eip155` so all EVM networks share one watch set (`MON-05`). */
    readonly networkFilter?: string;
  }) {
    this.ds = options.dataSource;
    this.family = options.family;
    this.networkFilter = options.networkFilter;
  }

  private normalizeLookupKey(address: string): string {
    if (this.family === 'eip155' || this.family === 'sui') {
      return address.toLowerCase();
    }
    return address;
  }

  async reload(): Promise<void> {
    const params: unknown[] = [this.family];
    let sql = `
      SELECT
        wd.digest,
        wd.family,
        wd.network,
        wd.address,
        wd.kind,
        wd.asset AS account_asset,
        wd.tier,
        wd.registered_at,
        p.deposit_address,
        p.deposit_bytes,
        p.asset AS payment_asset
      FROM watched_deposits wd
      INNER JOIN payments p ON p.digest = wd.digest
      WHERE wd.family = $1
    `;
    if (this.networkFilter !== undefined) {
      params.push(this.networkFilter);
      sql += ` AND wd.network = $2`;
    }

    const rows: Array<{
      digest: Buffer;
      family: string;
      network: string;
      address: string;
      kind: 'deposit' | 'ata' | 'jetton_wallet' | 'reference';
      account_asset: string | null;
      tier: 'hot' | 'warm' | 'cold';
      registered_at: Date | string;
      deposit_address: string;
      deposit_bytes: Buffer;
      payment_asset: string;
    }> = await this.ds.query(sql, params);

    const grouped = new Map<
      string,
      {
        base: Omit<WatchedDeposit, 'accounts'>;
        accounts: WatchedAccountEntry[];
      }
    >();

    for (const r of rows) {
      const digestHex = r.digest.toString('hex');
      let entry = grouped.get(digestHex);
      if (entry === undefined) {
        entry = {
          base: {
            digest: r.digest,
            family: r.family,
            network: r.network,
            deposit: r.deposit_address,
            depositBytes: r.deposit_bytes,
            asset: r.payment_asset,
            tier: r.tier,
            registeredAt:
              r.registered_at instanceof Date ? r.registered_at : new Date(r.registered_at),
          },
          accounts: [],
        };
        grouped.set(digestHex, entry);
      }
      entry.accounts.push({
        address: r.address,
        kind: r.kind,
        asset: r.account_asset,
      });
    }

    this.byAddress.clear();
    this.byDigest.clear();
    for (const [digestHex, entry] of grouped.entries()) {
      const watched: WatchedDeposit = {
        ...entry.base,
        accounts: entry.accounts,
      };
      this.byDigest.set(digestHex, watched);
      this.byAddress.set(this.normalizeLookupKey(watched.deposit), watched);
      for (const acc of watched.accounts) {
        this.byAddress.set(this.normalizeLookupKey(acc.address), watched);
      }
    }
  }

  async startListening(databaseUrl: string): Promise<void> {
    try {
      const client = new PgClient({ connectionString: databaseUrl });
      await client.connect();
      client.on('notification', () => {
        void this.reload().catch(() => {});
      });
      client.on('error', () => {
        // Reload continues on periodic poll
      });
      await client.query('LISTEN watched_deposits');
      this.listenClient = client;
    } catch {
      // Non-fatal; periodic reloads still catch registrations
    }
  }

  async stopListening(): Promise<void> {
    if (this.listenClient !== undefined) {
      await this.listenClient.end().catch(() => {});
      this.listenClient = undefined;
    }
  }

  lookup(address: string): WatchedDeposit | undefined {
    return this.byAddress.get(this.normalizeLookupKey(address));
  }

  all(): readonly WatchedDeposit[] {
    return [...this.byDigest.values()];
  }

  hot(): readonly WatchedDeposit[] {
    return this.byTier('hot');
  }

  byTier(tier: 'hot' | 'warm' | 'cold'): readonly WatchedDeposit[] {
    return [...this.byDigest.values()].filter((w) => w.tier === tier);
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
    // Quarantined: `digest = null` (`README.md` / `monitor.md` rule)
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
 * Idempotently inserts (or revives from `'dropped'`) a matched transfer row inside `mgr` (`MON-02`).
 * Returns the affected payment digest if `applyTransition` should run.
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

  const watched = watch.lookup(candidate.deposit);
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
  const confirmations = params.confirmations ?? (initialStatus === 'confirmed' ? confirmationsRequired : 0);

  // `ON CONFLICT (network, tx_hash, source)`: revives `'dropped'` OR upgrades `'detected'/'confirming'` -> `'confirmed'`,
  // otherwise no-op (`MON-02`).
  const rows: Array<{ id: string }> = await mgr.query(
    `
    INSERT INTO transfers (
      network, tx_hash, source, block_number, block_hash, block_time,
      deposit_bytes, from_address, asset, amount, method, status,
      confirmations, confirmations_required, role, match, digest, confirmed_at
    )
    VALUES (
      $1, $2, $3, $4, $5, $6,
      $7, $8, $9, $10, $11, $12,
      $13, $14, $15, $16, $17, $18
    )
    ON CONFLICT (network, tx_hash, source) DO UPDATE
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

  // Promote payment watch tier back to `hot` whenever new money arrives
  if (decision.digest !== null) {
    await mgr.query(
      `UPDATE watched_deposits SET tier = 'hot' WHERE digest = $1 AND tier <> 'hot'`,
      [decision.digest],
    );
  }

  return {
    changed: true,
    digest: decision.role === 'payment' ? decision.digest : null,
  };
}

/**
 * Inserts finalized `SweepFact`s into `settlements` (`SWP-05`), closes any matching `sweep_jobs`,
 * and calls `applyTransition` for every affected payment in the SAME transaction.
 * MUST ONLY BE CALLED FOR BLOCKS AT OR BEHIND THE NETWORK'S FINALITY HEAD (`D-173`).
 */
export async function applyFinalizedSweepFacts(
  mgr: EntityManager,
  facts: readonly SweepFact[],
  watch: WatchSet,
): Promise<number> {
  let insertedCount = 0;

  for (const fact of facts) {
    if (fact.kind !== 'swept' && fact.kind !== 'deferred') {
      continue;
    }

    const watched = watch.lookup(fact.deposit);
    if (watched === undefined) continue;

    const inserted: Array<{ id: string }> = await mgr.query(
      `
      INSERT INTO settlements (
        network, tx_hash, source, digest, deposit_bytes, asset, kind,
        merchant_amount, fee_amount, fee_to, swept_by, block_number, block_time
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      ON CONFLICT (network, tx_hash, source) DO NOTHING
      RETURNING id::text AS id
      `,
      [
        fact.network,
        fact.txHash,
        fact.source,
        watched.digest,
        Buffer.from(fact.depositBytes),
        fact.asset,
        fact.kind,
        (fact.merchantAmount ?? 0n).toString(10),
        (fact.feeAmount ?? 0n).toString(10),
        fact.feeTo ?? null,
        fact.sweptBy ?? null,
        fact.blockNumber.toString(10),
        fact.blockTime,
      ],
    );

    if (inserted.length > 0) {
      insertedCount += 1;

      // Close matching sweep job if this sweep tx was sent by zkpay's bot (`SWP-05`)
      await mgr.query(
        `
        UPDATE sweep_jobs sj
        SET state = 'settled', lease_until = NULL, updated_at = now()
        FROM sweep_transactions st
        WHERE sj.sweep_transaction_id = st.id
          AND st.network = $1
          AND lower(st.tx_hash) = lower($2)
          AND sj.state IN ('broadcast', 'included')
        `,
        [fact.network, fact.txHash],
      );

      await applyTransition(mgr, watched.digest, {
        kind: 'settlement',
        network: fact.network,
        txHash: fact.txHash,
        source: fact.source,
      });
    }
  }

  return insertedCount;
}

/**
 * Ingests a single canonical block atomically under the fenced `monitor_leases` row (`MON-01`, `MON-02`):
 * inserts `monitor_blocks`, upserts `transfers`, calls `applyTransition`, and advances `monitor_cursors`.
 */
export async function ingestCanonicalBlock(
  ds: DataSource,
  params: {
    readonly lease: MonitorLease;
    readonly header: BlockHeader;
    readonly candidates: readonly CandidateTransfer[];
    readonly watch: WatchSet;
    readonly registry: RegistryClient;
    readonly prefundSenders?: ReadonlySet<string>;
    readonly finalBlockNumber: bigint;
  },
): Promise<{ readonly insertedTransfers: number }> {
  return ds.transaction(async (mgr) => {
    await assertLeaseFence(mgr, params.lease);

    await mgr.query(
      `
      INSERT INTO monitor_blocks (network, block_number, block_hash, parent_hash, block_time, status)
      VALUES ($1, $2, $3, $4, $5, 'ingested')
      ON CONFLICT (network, block_number, block_hash) DO UPDATE SET status = 'ingested'
      `,
      [
        params.lease.network,
        params.header.number.toString(10),
        params.header.hash,
        params.header.parentHash,
        params.header.time,
      ],
    );

    let insertedTransfers = 0;
    for (const candidate of params.candidates) {
      const res = await upsertCandidateTransfer(mgr, {
        candidate,
        watch: params.watch,
        registry: params.registry,
        ...(params.prefundSenders !== undefined ? { prefundSenders: params.prefundSenders } : {}),
        initialStatus: 'detected',
      });
      if (res.changed) {
        insertedTransfers += 1;
        if (res.digest !== null) {
          await applyTransition(mgr, res.digest, {
            kind: 'transfer',
            network: candidate.network,
            txHash: candidate.txHash,
            source: candidate.source,
          });
        }
      }
    }

    // Move earlier blocks' `detected` transfers with at least one child block to `confirming`
    await mgr.query(
      `
      UPDATE transfers
      SET status = 'confirming',
          confirmations = GREATEST(1, ($2::numeric - block_number)::int)
      WHERE network = $1
        AND status IN ('detected', 'confirming')
        AND block_number < $2::numeric
      `,
      [params.lease.network, params.header.number.toString(10)],
    );

    // Advance tip cursor atomically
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

    return { insertedTransfers };
  });
}

/**
 * Confirms canonical transfers at or below `finalHeight` AND applies finalized `SweepFact`s
 * in one atomic transaction (`MON-01`, `MON-02`, `SWP-05`, `D-173`).
 */
export async function confirmUpToFinalHead(
  ds: DataSource,
  params: {
    readonly lease: MonitorLease;
    readonly finalHeight: bigint;
    readonly tipHeight: bigint;
    readonly finalizedSweepFacts: readonly SweepFact[];
    readonly watch: WatchSet;
  },
): Promise<{ readonly confirmedTransfers: number; readonly recordedSettlements: number }> {
  return ds.transaction(async (mgr) => {
    await assertLeaseFence(mgr, params.lease);

    const rawConfirmed: unknown = await mgr.query(
      `
      UPDATE transfers t
      SET status = 'confirmed',
          confirmations = GREATEST(1, ($3::numeric - t.block_number)::int),
          confirmed_at = COALESCE(t.confirmed_at, now())
      FROM monitor_blocks mb
      WHERE t.network = $1
        AND t.status IN ('detected', 'confirming')
        AND t.block_number <= $2::numeric
        AND mb.network = t.network
        AND mb.block_number = t.block_number
        AND mb.block_hash = t.block_hash
        AND mb.status = 'ingested'
      RETURNING t.digest, t.network, t.tx_hash, t.source, t.role
      `,
      [params.lease.network, params.finalHeight.toString(10), params.tipHeight.toString(10)],
    );
    const rows = unwrapReturningRows<{
      digest: Buffer | null;
      network: string;
      tx_hash: string;
      source: string;
      role: string;
    }>(rawConfirmed);

    for (const r of rows) {
      if (r.digest !== null && r.role === 'payment') {
        await applyTransition(mgr, r.digest, {
          kind: 'transfer',
          network: r.network,
          txHash: r.tx_hash,
          source: r.source,
        });
      }
    }

    const recordedSettlements = await applyFinalizedSweepFacts(
      mgr,
      params.finalizedSweepFacts,
      params.watch,
    );

    await mgr.query(
      `
      UPDATE monitor_cursors
      SET final_block = GREATEST(final_block, $2::numeric),
          updated_at = now()
      WHERE network = $1
      `,
      [params.lease.network, params.finalHeight.toString(10)],
    );

    return {
      confirmedTransfers: rows.length,
      recordedSettlements,
    };
  });
}

/**
 * Rewinds a reorg back to `commonAncestorHeight` in one atomic transaction (`MON-01`):
 * marks blocks above `commonAncestorHeight` as `'orphaned'`, marks their transfers `'dropped'`,
 * runs `applyTransition` for every affected payment, moves any affected `included` sweep jobs
 * back to `'building'`, and rewinds `monitor_cursors` to `commonAncestorHeight`.
 */
export async function rewindReorgToAncestor(
  ds: DataSource,
  params: {
    readonly lease: MonitorLease;
    readonly ancestorHeight: bigint;
    readonly ancestorHash: string;
  },
): Promise<{ readonly orphanedBlocks: number; readonly droppedTransfers: number }> {
  return ds.transaction(async (mgr) => {
    await assertLeaseFence(mgr, params.lease);

    const rawOrphaned: unknown = await mgr.query(
      `
      UPDATE monitor_blocks
      SET status = 'orphaned'
      WHERE network = $1 AND block_number > $2::numeric AND status = 'ingested'
      RETURNING block_number::text AS block_number, block_hash
      `,
      [params.lease.network, params.ancestorHeight.toString(10)],
    );
    const orphanedBlocksRows = unwrapReturningRows<{ block_number: string; block_hash: string }>(
      rawOrphaned,
    );

    const rawDropped: unknown = await mgr.query(
      `
      UPDATE transfers
      SET status = 'dropped'
      WHERE network = $1 AND block_number > $2::numeric AND status IN ('detected', 'confirming')
      RETURNING digest, network, tx_hash, source, role
      `,
      [params.lease.network, params.ancestorHeight.toString(10)],
    );
    const droppedRows = unwrapReturningRows<{
      digest: Buffer | null;
      network: string;
      tx_hash: string;
      source: string;
      role: string;
    }>(rawDropped);

    for (const r of droppedRows) {
      if (r.digest !== null && r.role === 'payment') {
        await applyTransition(mgr, r.digest, {
          kind: 'transfer',
          network: r.network,
          txHash: r.tx_hash,
          source: r.source,
        });
      }
    }

    // Reorged included sweep transactions go back to `building` (`sweeper.md`)
    await mgr.query(
      `
      UPDATE sweep_jobs sj
      SET state = 'building', lease_until = NULL, updated_at = now()
      FROM sweep_transactions st
      WHERE sj.sweep_transaction_id = st.id
        AND st.network = $1
        AND st.included_block > $2::numeric
        AND sj.state = 'included'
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

    return {
      orphanedBlocks: orphanedBlocksRows.length,
      droppedTransfers: droppedRows.length,
    };
  });
}
