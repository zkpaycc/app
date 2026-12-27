import {
  FAILED_AFTER_TRIES,
  OperatorTxEntity,
  PaymentEntity,
  applyTransitions,
  deleteEmptyBalances,
  lockPayments,
  unwrapReturningRows,
} from '@app/db';
import type { StructuredLogger } from '@app/domain';
import { In, MoreThanOrEqual, type DataSource, type EntityManager } from 'typeorm';
import type {
  BalanceKey,
  ClaimedBalance,
  DueBalance,
  InFlightRecord,
  MinedOutcome,
  SweepFailure,
} from './adapter.js';

export type { BalanceKey, ClaimedBalance, DueBalance, SweepFailure };

const RETRY_REFUSED_AFTER_SECONDS = 60;
/** After as long as the balance has waited so far, from a minute to a day. */
const LOOK_AGAIN = `now() + least(greatest(now() - b.waiting_since, interval '1 minute'), interval '1 day')`;
/** A mined sweep is final by then on every network, and recorded if it moved money. */
const IN_AN_HOUR = `now() + interval '1 hour'`;
/** Each sweep that is mined costs gas, and a destination can make it fail on purpose. */
const SWEEP_AGAIN = `CASE WHEN b.attempts + 1 < ${String(FAILED_AFTER_TRIES)} THEN ${IN_AN_HOUR} END`;

export type SignedTransaction = Pick<
  OperatorTxEntity,
  'signerAddress' | 'rawTx' | 'txHash' | 'feeCap'
> &
  Partial<Pick<OperatorTxEntity, 'nonce' | 'validUntil'>>;

export interface Inclusion {
  readonly txHash: string;
  readonly revertReason?: string;
  /** Balances that the transaction did not move although it worked. */
  readonly failures?: readonly SweepFailure[];
}

export function inclusionOf(outcome: MinedOutcome): Inclusion {
  return {
    txHash: outcome.txHash,
    ...(outcome.succeeded ? {} : { revertReason: outcome.revertReason ?? 'The transaction failed' }),
    ...(outcome.itemFailures !== undefined && { failures: outcome.itemFailures }),
  };
}

/** Counts the highest cost of each transaction. Of the versions of a nonce only one is mined. */
export async function readSpentToday(
  dataSource: DataSource,
  network: string,
  signerAddress: string,
): Promise<bigint> {
  const [row] = await dataSource.query<{ readonly spent: string }[]>(
    `SELECT coalesce(sum(spent), 0)::text AS spent
     FROM (
       SELECT CASE WHEN nonce IS NULL THEN sum(fee_cap) ELSE max(fee_cap) END AS spent
       FROM operator_txs
       WHERE network = $1 AND signer_address = $2 AND status NOT IN ('expired', 'replaced')
         AND created_at >= date_trunc('day', now(), 'UTC')
       GROUP BY nonce
     ) AS per_nonce`,
    [network, signerAddress],
  );
  return BigInt(row?.spent ?? 0);
}

/**
 * Durable Postgres store for the sweeper's queue (`unswept_balances`) and signed transactions
 * (`operator_txs`). Every transaction is stored with its claims before broadcast so a crash or
 * Valkey flush loses no transaction and never sweeps a balance twice at the same time.
 */
export class SweepStore {
  constructor(
    private readonly dataSource: DataSource,
    private readonly network: string,
    private readonly logger: StructuredLogger,
  ) {}

  /**
   * Reads the covering index alone for all that is due, and joins tables only for the selected rows.
   * Reserves up to 80% of slots for fresh balances (`attempts = 0`) and 20% for retries (`attempts > 0`),
   * filling any unused slots from the other bucket so neither can starve the other.
   */
  async listDue(query: {
    readonly thresholds: ReadonlyMap<string, bigint>;
    readonly anchors: readonly Buffer[];
    readonly limit: number;
  }): Promise<DueBalance[]> {
    if (query.limit <= 0 || query.thresholds.size === 0 || query.anchors.length === 0) return [];
    const freshQuota = Math.ceil(query.limit * 0.8);
    const retryQuota = query.limit - freshQuota;
    const rows = await this.dataSource.query<(DueBalance & { readonly threshold: string })[]>(
      `WITH due AS (
         SELECT b.digest, b.asset, worth.threshold, b.next_attempt_at, b.waiting_since, b.attempts,
                row_number() OVER (
                  PARTITION BY (b.attempts > 0)
                  ORDER BY b.next_attempt_at, b.waiting_since
                ) AS bucket_rank
         FROM unnest($1::text[], $2::numeric[]) AS worth (asset, threshold)
         JOIN unswept_balances b ON b.asset = worth.asset AND b.amount >= worth.threshold
         WHERE b.operator_tx_id IS NULL AND b.next_attempt_at <= now()
       )
       SELECT b.digest, b.asset, due.threshold::text, p.id_bytes AS "idBytes",
              p.deposit_address AS "depositAddress", p.destination, b.attempts,
              b.last_error AS "lastError", b.max_batch_size AS "maxBatchSize"
       FROM due JOIN unswept_balances b USING (digest, asset) JOIN payments p USING (digest)
       WHERE p.anchor = ANY($3::bytea[])
       ORDER BY
         CASE
           WHEN due.attempts = 0 AND due.bucket_rank <= $5 THEN 0
           WHEN due.attempts > 0 AND due.bucket_rank <= $6 THEN 1
           ELSE 2
         END,
         due.next_attempt_at,
         due.waiting_since
       LIMIT $4`,
      [
        [...query.thresholds.keys()],
        [...query.thresholds.values()].map(String),
        query.anchors,
        query.limit,
        freshQuota,
        retryQuota,
      ],
    );
    return rows.map((row) => ({ ...row, threshold: BigInt(row.threshold) }));
  }

  /** Reloads specific unclaimed balances still at or above threshold (used by BullMQ batch jobs). */
  async listByKeys(
    keys: readonly BalanceKey[],
    thresholds: ReadonlyMap<string, bigint>,
    anchors: readonly Buffer[],
  ): Promise<DueBalance[]> {
    if (keys.length === 0 || thresholds.size === 0 || anchors.length === 0) return [];
    const rows = await this.dataSource.query<(DueBalance & { readonly threshold: string })[]>(
      `SELECT b.digest, b.asset, worth.threshold::text, p.id_bytes AS "idBytes",
              p.deposit_address AS "depositAddress", p.destination, b.attempts,
              b.last_error AS "lastError", b.max_batch_size AS "maxBatchSize"
       FROM unnest($1::bytea[], $2::text[]) WITH ORDINALITY AS wanted (digest, asset, position)
       JOIN unswept_balances b USING (digest, asset)
       JOIN unnest($3::text[], $4::numeric[]) AS worth (asset, threshold) ON worth.asset = b.asset
       JOIN payments p USING (digest)
       WHERE b.operator_tx_id IS NULL
         AND b.next_attempt_at IS NOT NULL
         AND b.amount >= worth.threshold
         AND p.anchor = ANY($5::bytea[])
       ORDER BY wanted.position`,
      [
        ...keysOf(keys),
        [...thresholds.keys()],
        [...thresholds.values()].map(String),
        anchors,
      ],
    );
    return rows.map((row) => ({ ...row, threshold: BigInt(row.threshold) }));
  }

  async hasMoreDue(
    thresholds: ReadonlyMap<string, bigint>,
    anchors: readonly Buffer[],
  ): Promise<boolean> {
    if (thresholds.size === 0 || anchors.length === 0) return false;
    const rows = await this.dataSource.query<{ readonly exists: boolean }[]>(
      `SELECT EXISTS (
         SELECT 1
         FROM unnest($1::text[], $2::numeric[]) AS worth (asset, threshold)
         JOIN unswept_balances b ON b.asset = worth.asset AND b.amount >= worth.threshold
         JOIN payments p USING (digest)
         WHERE b.operator_tx_id IS NULL
           AND b.next_attempt_at <= now()
           AND p.anchor = ANY($3::bytea[])
       ) AS exists`,
      [[...thresholds.keys()], [...thresholds.values()].map(String), anchors],
    );
    return rows[0]?.exists === true;
  }

  listInFlight(): Promise<OperatorTxEntity[]> {
    return this.dataSource.getRepository(OperatorTxEntity).find({
      where: { network: this.network, status: In(['signed', 'broadcast']) },
      order: { createdAt: 'ASC' },
    });
  }

  /** Finds any currently in-flight transaction(s) already claiming any of `keys`. */
  async findInFlightForKeys(keys: readonly BalanceKey[]): Promise<OperatorTxEntity[]> {
    if (keys.length === 0) return [];
    const rows = await this.dataSource.query<{ readonly id: string }[]>(
      `SELECT DISTINCT b.operator_tx_id AS id
       FROM unnest($1::bytea[], $2::text[]) AS wanted (digest, asset)
       JOIN unswept_balances b USING (digest, asset)
       WHERE b.operator_tx_id IS NOT NULL`,
      keysOf(keys),
    );
    if (rows.length === 0) return [];
    const txIds = rows.map(({ id }) => id);
    return this.dataSource.getRepository(OperatorTxEntity).find({
      where: [
        { network: this.network, id: In(txIds), status: In(['signed', 'broadcast']) },
        { network: this.network, replacesId: In(txIds), status: In(['signed', 'broadcast']) },
      ],
      order: { createdAt: 'ASC' },
    });
  }

  /** Sums max fee_cap per logical in-flight tx for a wallet (for parallel spendable-funds checks). */
  async readInFlightLoad(
    signerAddress: string,
  ): Promise<{ readonly count: number; readonly feeCaps: bigint }> {
    const [row] = await this.dataSource.query<{ readonly count: string; readonly caps: string }[]>(
      `SELECT count(*)::text AS count, coalesce(sum(cap), 0)::text AS caps
       FROM (
         SELECT max(fee_cap) AS cap
         FROM operator_txs
         WHERE network = $1 AND lower(signer_address) = lower($2)
           AND status IN ('signed', 'broadcast')
         GROUP BY COALESCE(nonce::text, id::text)
       ) AS active`,
      [this.network, signerAddress],
    );
    return { count: Number(row?.count ?? 0), feeCaps: BigInt(row?.caps ?? 0) };
  }

  async countExpiredReplacements(signerAddress: string, nonce: bigint): Promise<number> {
    const [row] = await this.dataSource.query<{ readonly count: string }[]>(
      `SELECT count(*)::text AS count
       FROM operator_txs
       WHERE network = $1 AND lower(signer_address) = lower($2)
         AND nonce = $3 AND replaces_id IS NOT NULL AND status = 'expired'`,
      [this.network, signerAddress, nonce.toString(10)],
    );
    return Number(row?.count ?? 0);
  }

  async listPaymentIds({ digests }: Pick<InFlightRecord, 'digests'>): Promise<Buffer[]> {
    if (digests.length === 0) return [];
    const payments = await this.dataSource
      .getRepository(PaymentEntity)
      .find({ select: { idBytes: true }, where: { digest: In([...digests]) } });
    return payments.map(({ idBytes }) => idBytes);
  }

  listClaimed(versions: readonly Pick<InFlightRecord, 'id'>[]): Promise<ClaimedBalance[]> {
    if (versions.length === 0) return Promise.resolve([]);
    return this.dataSource.query<ClaimedBalance[]>(
      `SELECT b.digest, b.asset, p.deposit_address AS "depositAddress"
       FROM unswept_balances b
       JOIN payments p USING (digest)
       WHERE b.operator_tx_id = ANY($1::uuid[])`,
      [idsOf(versions)],
    );
  }

  async reserve(
    transaction: SignedTransaction,
    balances: readonly BalanceKey[],
  ): Promise<OperatorTxEntity> {
    const digests = digestsOf(balances);
    const stored = await this.change(digests, async (manager) => {
      const operatorTx = await this.insert(manager, { ...transaction, digests, purpose: 'sweep' });
      await claim(manager, operatorTx, balances);
      return operatorTx;
    });
    this.log('info', 'sweep_signed', stored, { balances: balances.length });
    return stored;
  }

  async reserveReplacement(
    transaction: SignedTransaction,
    { id, digests }: Pick<InFlightRecord, 'id' | 'digests'>,
    purpose: 'sweep' | 'cancel' = 'sweep',
  ): Promise<OperatorTxEntity> {
    const stored = await this.insert(this.dataSource.manager, {
      ...transaction,
      digests: [...digests],
      replacesId: id,
      purpose,
    });
    this.log('info', purpose === 'cancel' ? 'sweep_cancel_signed' : 'sweep_replacement_signed', stored);
    return stored;
  }

  async recordBroadcast(transaction: Pick<InFlightRecord, 'id'>): Promise<void> {
    await this.dataSource.query(
      `UPDATE operator_txs SET status = 'broadcast', broadcast_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'signed'`,
      [transaction.id],
    );
  }

  /**
   * The monitor tells what the transaction moved, once it is final. A balance that is still there
   * later is swept again.
   */
  async settle(versions: readonly InFlightRecord[], inclusion: Inclusion): Promise<void> {
    const { txHash, revertReason, failures = [] } = inclusion;
    const status = revertReason === undefined ? 'included' : 'reverted';
    await this.change(digestsIn(versions), async (manager) => {
      await manager.query(
        `UPDATE operator_txs
         SET status = CASE WHEN tx_hash = $2 THEN $3 ELSE 'replaced' END, updated_at = now()
         WHERE id = ANY($1::uuid[])`,
        [idsOf(versions), txHash, status],
      );
      await releaseRecorded(manager, versions);
      const unrecorded = await awaitRecord(manager, versions);
      const failed =
        revertReason === undefined
          ? failures
          : unrecorded.map((balance) => ({ ...balance, reason: revertReason }));
      await this.countFailures(manager, failed, SWEEP_AGAIN);
      await deleteEmptyBalances(manager, digestsIn(versions));
    });
    this.logger.info('sweep_mined', {
      network: this.network,
      tx_hash: txHash,
      status,
      reason: revertReason,
    });
  }

  /**
   * Settles a nonce whose 21k-gas self-cancel transaction was mined.
   * - Original batch > 1: releases balances and halves `max_batch_size` so any poison item is
   *   isolated in O(log N) passes without burning attempts on innocent neighbors.
   * - Original batch == 1: counts a mined failure (`SWEEP_AGAIN`), giving up after 3 tries.
   */
  async settleCancelled(
    versions: readonly InFlightRecord[],
    cancelTxHash: string,
    reason: string,
  ): Promise<void> {
    await this.change(digestsIn(versions), async (manager) => {
      await manager.query(
        `UPDATE operator_txs
         SET status = CASE WHEN tx_hash = $2 THEN 'included' ELSE 'replaced' END, updated_at = now()
         WHERE id = ANY($1::uuid[])`,
        [idsOf(versions), cancelTxHash],
      );
      const released = unwrapReturningRows<BalanceKey>(
        await manager.query(
          `UPDATE unswept_balances
           SET operator_tx_id = NULL, mined_tx_id = NULL, last_error = $2, next_attempt_at = now()
           WHERE operator_tx_id = ANY($1::uuid[])
           RETURNING digest, asset`,
          [idsOf(versions), reason],
        ),
      );
      if (released.length > 1) {
        const nextCap = Math.ceil(released.length / 2);
        await applyBatchCap(manager, released, nextCap);
      } else if (released.length === 1) {
        await this.countFailures(
          manager,
          released.map((balance) => ({ ...balance, reason })),
          SWEEP_AGAIN,
        );
      }
      await deleteEmptyBalances(manager, digestsIn(versions));
    });
    this.logger.warn('sweep_cancelled', {
      network: this.network,
      tx_hash: cancelTxHash,
      reason,
    });
  }

  /**
   * After a reorg the next nonce can be one that we used. Every transaction from there on is under way
   * again then, with what it sweeps. A failure stays counted, as it is still the same try.
   */
  async reopen(signerAddress: string, nextNonce: bigint): Promise<boolean> {
    const dropped = await this.dataSource.getRepository(OperatorTxEntity).findBy({
      network: this.network,
      signerAddress,
      nonce: MoreThanOrEqual(nextNonce.toString(10)),
      status: In(['included', 'reverted', 'replaced']),
    });
    if (dropped.length === 0) return false;
    await this.change(digestsIn(dropped), async (manager) => {
      await manager.query(
        `UPDATE operator_txs SET status = 'signed', broadcast_at = NULL, updated_at = now()
         WHERE id = ANY($1::uuid[])`,
        [idsOf(dropped)],
      );
      await manager.query(
        `UPDATE unswept_balances SET operator_tx_id = mined_tx_id, mined_tx_id = NULL
         WHERE digest = ANY($1::bytea[]) AND mined_tx_id = ANY($2::uuid[])`,
        [digestsIn(dropped), idsOf(dropped)],
      );
    });
    for (const transaction of dropped) this.log('warn', 'sweep_dropped_by_reorg', transaction);
    return true;
  }

  /** Says nothing about the payments, so it counts no attempt. */
  async expire(
    versions: readonly InFlightRecord[],
    reason: string,
    retryInSeconds = 0,
  ): Promise<void> {
    await this.change(digestsIn(versions), async (manager) => {
      await manager.query(
        `UPDATE operator_txs SET status = 'expired', updated_at = now() WHERE id = ANY($1::uuid[])`,
        [idsOf(versions)],
      );
      const released = unwrapReturningRows<BalanceKey>(
        await manager.query(
          `UPDATE unswept_balances
           SET operator_tx_id = NULL, last_error = $2,
               next_attempt_at = now() + $3::int * interval '1 second'
           WHERE operator_tx_id = ANY($1::uuid[])
           RETURNING digest, asset`,
          [idsOf(versions), reason, retryInSeconds],
        ),
      );
      await deleteEmptyBalances(manager, digestsOf(released));
    });
    for (const version of versions) this.log('warn', 'sweep_expired', version, { reason });
  }

  /** Expires transactions and applies `LOOK_AGAIN` (1m..1d) backoff to released balances. */
  async expireWithBackoff(versions: readonly InFlightRecord[], reason: string): Promise<void> {
    await this.change(digestsIn(versions), async (manager) => {
      await manager.query(
        `UPDATE operator_txs SET status = 'expired', updated_at = now() WHERE id = ANY($1::uuid[])`,
        [idsOf(versions)],
      );
      const released = unwrapReturningRows<BalanceKey>(
        await manager.query(
          `UPDATE unswept_balances AS b
           SET operator_tx_id = NULL, last_error = $2, next_attempt_at = ${LOOK_AGAIN}
           WHERE b.operator_tx_id = ANY($1::uuid[])
           RETURNING b.digest, b.asset`,
          [idsOf(versions), reason],
        ),
      );
      await deleteEmptyBalances(manager, digestsOf(released));
    });
    for (const version of versions) this.log('warn', 'sweep_expired', version, { reason });
  }

  /**
   * Expires a lifetime-bounded tx (e.g. Solana blockhash): allows 1 immediate retry (at urgent fee
   * when `last_error` was not already `reason`), then backs off via `LOOK_AGAIN` so persistently
   * expiring sweeps cannot monopolize slots.
   */
  async expireAfterLifetime(versions: readonly InFlightRecord[], reason: string): Promise<void> {
    await this.change(digestsIn(versions), async (manager) => {
      await manager.query(
        `UPDATE operator_txs SET status = 'expired', updated_at = now() WHERE id = ANY($1::uuid[])`,
        [idsOf(versions)],
      );
      const released = unwrapReturningRows<BalanceKey>(
        await manager.query(
          `UPDATE unswept_balances AS b
           SET operator_tx_id = NULL,
               next_attempt_at = CASE WHEN b.last_error IS DISTINCT FROM $2 THEN now() ELSE ${LOOK_AGAIN} END,
               last_error = $2
           WHERE b.operator_tx_id = ANY($1::uuid[])
           RETURNING b.digest, b.asset`,
          [idsOf(versions), reason],
        ),
      );
      await deleteEmptyBalances(manager, digestsOf(released));
    });
    for (const version of versions) this.log('warn', 'sweep_expired', version, { reason });
  }

  /**
   * Expires a tx refused at broadcast:
   * - Multi-item batch: halves `max_batch_size` and releases immediately for bisection.
   * - Single-item tx: counts a failure with `LOOK_AGAIN` backoff (no infinite 60s poison loop).
   */
  async expireForBisection(versions: readonly InFlightRecord[], reason: string): Promise<void> {
    await this.change(digestsIn(versions), async (manager) => {
      await manager.query(
        `UPDATE operator_txs SET status = 'expired', updated_at = now() WHERE id = ANY($1::uuid[])`,
        [idsOf(versions)],
      );
      const released = unwrapReturningRows<BalanceKey>(
        await manager.query(
          `UPDATE unswept_balances
           SET operator_tx_id = NULL, last_error = $2, next_attempt_at = now()
           WHERE operator_tx_id = ANY($1::uuid[])
           RETURNING digest, asset`,
          [idsOf(versions), reason],
        ),
      );
      if (released.length > 1) {
        const nextCap = Math.ceil(released.length / 2);
        await applyBatchCap(manager, released, nextCap);
        this.logger.warn('sweep_bisected', {
          network: this.network,
          balances: released.length,
          next_batch_size: nextCap,
          reason,
        });
      } else if (released.length === 1) {
        await this.countFailures(
          manager,
          released.map((balance) => ({ ...balance, reason })),
          LOOK_AGAIN,
        );
      }
      await deleteEmptyBalances(manager, digestsOf(released));
    });
    for (const version of versions) this.log('warn', 'sweep_expired', version, { reason });
  }

  /** Halves `max_batch_size` for balances whose batch failed pre-broadcast (e.g. policy error). */
  async markBisect(balances: readonly BalanceKey[], reason: string): Promise<void> {
    if (balances.length <= 1) return;
    const nextCap = Math.ceil(balances.length / 2);
    await this.withPaymentsLocked(digestsOf(balances), async (manager) => {
      await applyBatchCap(manager, balances, nextCap);
      await manager.query(
        `UPDATE unswept_balances AS b
         SET last_error = $3, next_attempt_at = now()
         FROM unnest($1::bytea[], $2::text[]) AS balance (digest, asset)
         WHERE b.digest = balance.digest AND b.asset = balance.asset AND b.operator_tx_id IS NULL`,
        [...keysOf(balances), reason],
      );
    });
    this.logger.warn('sweep_bisected', {
      network: this.network,
      balances: balances.length,
      next_batch_size: nextCap,
      reason,
    });
  }

  /** Quarantines individual balances (stops bot retries and exposes `forward_failed` + error log). */
  async quarantine(failures: readonly SweepFailure[]): Promise<void> {
    if (failures.length === 0) return;
    await this.change(digestsOf(failures), async (manager) => {
      const quarantined = unwrapReturningRows<SweepFailure>(
        await manager.query(
          `UPDATE unswept_balances AS b
           SET attempts = GREATEST(b.attempts + 1, $4),
               last_error = failure.reason,
               mined_tx_id = NULL,
               next_attempt_at = NULL
           FROM unnest($1::bytea[], $2::text[], $3::text[]) AS failure (digest, asset, reason)
           WHERE b.digest = failure.digest AND b.asset = failure.asset AND b.operator_tx_id IS NULL
           RETURNING b.digest, b.asset, b.last_error AS reason`,
          [...keysOf(failures), failures.map(({ reason }) => reason), FAILED_AFTER_TRIES],
        ),
      );
      for (const { digest, asset, reason } of quarantined) {
        this.logger.error('sweep_quarantined', {
          network: this.network,
          digest: digest.toString('hex'),
          asset,
          reason,
        });
      }
    });
  }

  /**
   * Called when a BullMQ batch child job exhausts all retries: ensures any remaining unclaimed
   * balances from that batch back off (`LOOK_AGAIN`) so they don't immediately poison the next tick.
   */
  async recordBatchExhausted(balances: readonly BalanceKey[], reason: string): Promise<void> {
    if (balances.length === 0) return;
    await this.change(digestsOf(balances), async (manager) => {
      await manager.query(
        `UPDATE unswept_balances AS b
         SET last_error = $3,
             next_attempt_at = CASE
               WHEN b.next_attempt_at IS NULL THEN NULL
               WHEN b.next_attempt_at > now() THEN b.next_attempt_at
               ELSE ${LOOK_AGAIN}
             END
         FROM unnest($1::bytea[], $2::text[]) AS balance (digest, asset)
         WHERE b.digest = balance.digest AND b.asset = balance.asset AND b.operator_tx_id IS NULL`,
        [...keysOf(balances), reason],
      );
    });
  }

  async fail(failures: readonly SweepFailure[]): Promise<void> {
    if (failures.length === 0) return;
    await this.change(digestsOf(failures), (manager) =>
      this.countFailures(manager, failures, LOOK_AGAIN),
    );
  }

  async postpone(balances: readonly BalanceKey[]): Promise<void> {
    await this.reschedule(balances, LOOK_AGAIN);
  }

  /** The first of them is the first at the back. */
  async moveToBack(balances: readonly BalanceKey[]): Promise<void> {
    await this.reschedule(balances, `now() + balance.position * interval '1 microsecond'`);
  }

  /** Compat helper used by existing store tests and broadcast recording. */
  async recordReception(
    transaction: InFlightRecord,
    result:
      | { readonly reception: 'accepted'; readonly answer?: unknown }
      | { readonly reception: 'refused' | 'unclear'; readonly reason: string },
  ): Promise<void> {
    if (result.reception === 'refused') {
      await this.expire([transaction], result.reason, RETRY_REFUSED_AFTER_SECONDS);
    } else if (result.reception === 'unclear') {
      this.log('warn', 'sweep_not_accepted', transaction, { reason: result.reason });
    } else {
      await this.recordBroadcast(transaction);
    }
  }

  /** What a payment shows does not depend on when its balances are looked at next. */
  private async reschedule(balances: readonly BalanceKey[], nextAttemptAt: string): Promise<void> {
    if (balances.length === 0) return;
    await this.withPaymentsLocked(digestsOf(balances), (manager) =>
      manager.query(
        `UPDATE unswept_balances AS b SET next_attempt_at = ${nextAttemptAt}
         FROM unnest($1::bytea[], $2::text[]) WITH ORDINALITY AS balance (digest, asset, position)
         WHERE b.digest = balance.digest AND b.asset = balance.asset AND b.operator_tx_id IS NULL`,
        keysOf(balances),
      ),
    );
  }

  private change<T>(
    digests: readonly Buffer[],
    write: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    return this.withPaymentsLocked(digests, async (manager) => {
      const result = await write(manager);
      await applyTransitions(manager, digests);
      return result;
    });
  }

  /** Takes the locks in the same order as the monitor. */
  private withPaymentsLocked<T>(
    digests: readonly Buffer[],
    write: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    return this.dataSource.transaction(async (manager) => {
      await lockPayments(manager, digests);
      return write(manager);
    });
  }

  /** A transaction built again from the same parts has the same hash. It then replaces the expired one. */
  private async insert(
    manager: EntityManager,
    transaction: SignedTransaction & Partial<OperatorTxEntity>,
  ): Promise<OperatorTxEntity> {
    const { txHash } = transaction;
    const result = await manager
      .createQueryBuilder()
      .insert()
      .into(OperatorTxEntity)
      .values({
        purpose: 'sweep',
        ...transaction,
        network: this.network,
        status: 'signed',
      })
      .orUpdate(
        ['raw_tx', 'status', 'purpose', 'broadcast_at', 'created_at', 'updated_at'],
        ['network', 'tx_hash'],
        { overwriteCondition: { where: `operator_txs.status = 'expired'` } },
      )
      .returning('id')
      .execute();
    const [stored] = result.raw as { readonly id: string }[];
    if (stored === undefined) throw new Error(`Transaction ${txHash} is already stored`);
    return manager.findOneByOrFail(OperatorTxEntity, { id: stored.id });
  }

  private async countFailures(
    manager: EntityManager,
    failures: readonly SweepFailure[],
    nextAttemptAt: string,
  ): Promise<void> {
    if (failures.length === 0) return;
    const counted = unwrapReturningRows<SweepFailure & { readonly isGivenUp: boolean }>(
      await manager.query(
        `UPDATE unswept_balances AS b
         SET attempts = b.attempts + 1, last_error = failure.reason, mined_tx_id = NULL,
             next_attempt_at = ${nextAttemptAt}
         FROM unnest($1::bytea[], $2::text[], $3::text[]) AS failure (digest, asset, reason)
         WHERE b.digest = failure.digest AND b.asset = failure.asset AND b.operator_tx_id IS NULL
         RETURNING b.digest, b.asset, b.last_error AS reason, b.next_attempt_at IS NULL AS "isGivenUp"`,
        [...keysOf(failures), failures.map(({ reason }) => reason)],
      ),
    );
    for (const { digest, asset, reason, isGivenUp } of counted) {
      const details = { network: this.network, digest: digest.toString('hex'), asset, reason };
      if (isGivenUp) this.logger.error('sweep_given_up', details);
      else this.logger.warn('sweep_failed', details);
    }
  }

  private log(
    level: 'info' | 'warn',
    message: string,
    { txHash, nonce }: Pick<InFlightRecord, 'txHash' | 'nonce'>,
    details: Readonly<Record<string, unknown>> = {},
  ): void {
    this.logger[level](message, { network: this.network, tx_hash: txHash, nonce, ...details });
  }
}

async function applyBatchCap(
  manager: EntityManager,
  balances: readonly BalanceKey[],
  cap: number,
): Promise<void> {
  await manager.query(
    `UPDATE unswept_balances AS b
     SET max_batch_size = LEAST(COALESCE(b.max_batch_size, $3), $3)
     FROM unnest($1::bytea[], $2::text[]) AS balance (digest, asset)
     WHERE b.digest = balance.digest AND b.asset = balance.asset AND b.operator_tx_id IS NULL`,
    [...keysOf(balances), cap],
  );
}

async function claim(
  manager: EntityManager,
  { id }: OperatorTxEntity,
  balances: readonly BalanceKey[],
): Promise<void> {
  const claimed = unwrapReturningRows(
    await manager.query(
      `UPDATE unswept_balances AS b
       SET operator_tx_id = $3, mined_tx_id = NULL
       FROM unnest($1::bytea[], $2::text[]) AS balance (digest, asset)
       WHERE b.digest = balance.digest AND b.asset = balance.asset AND b.operator_tx_id IS NULL
       RETURNING b.digest`,
      [...keysOf(balances), id],
    ),
  );
  if (claimed.length !== balances.length) {
    throw new Error('Another transaction is already sweeping one of the balances');
  }
}

/** The monitor can be the first to see a sweep, and has then said what happens to the balance. */
async function releaseRecorded(
  manager: EntityManager,
  versions: readonly Pick<InFlightRecord, 'id'>[],
): Promise<void> {
  await manager.query(
    `UPDATE unswept_balances AS b
     SET operator_tx_id = NULL
     WHERE b.operator_tx_id = ANY($1::uuid[]) AND EXISTS (
       SELECT FROM operator_txs o
       JOIN transfers t USING (network, tx_hash)
       WHERE o.id = ANY($1::uuid[]) AND t.digest = b.digest AND t.asset = b.asset
         AND t.match = 'swept' AND t.status = 'confirmed'
     )`,
    [idsOf(versions)],
  );
}

async function awaitRecord(
  manager: EntityManager,
  versions: readonly Pick<InFlightRecord, 'id'>[],
): Promise<BalanceKey[]> {
  return unwrapReturningRows<BalanceKey>(
    await manager.query(
      `UPDATE unswept_balances
       SET operator_tx_id = NULL, mined_tx_id = operator_tx_id, last_error = NULL,
           next_attempt_at = ${IN_AN_HOUR}
       WHERE operator_tx_id = ANY($1::uuid[])
       RETURNING digest, asset`,
      [idsOf(versions)],
    ),
  );
}

function keysOf(balances: readonly BalanceKey[]): [Buffer[], string[]] {
  return [digestsOf(balances), balances.map(({ asset }) => asset)];
}

function digestsOf(balances: readonly BalanceKey[]): Buffer[] {
  return balances.map(({ digest }) => digest);
}

function digestsIn(versions: readonly Pick<InFlightRecord, 'digests'>[]): Buffer[] {
  return versions.flatMap(({ digests }) => [...digests]);
}

function idsOf(versions: readonly Pick<InFlightRecord, 'id'>[]): string[] {
  return versions.map(({ id }) => id);
}
