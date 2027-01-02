import {
  FAILED_AFTER_TRIES,
  OperatorTxEntity,
  PaymentEntity,
  applyTransitions,
  deleteEmptyBalances,
  lockPayments,
  unwrapReturningRows,
} from '@app/db';
import { canonicalWatchAddressForFamily, familyFromNetwork, type StructuredLogger } from '@app/domain';
import { In, MoreThanOrEqual, type DataSource, type EntityManager } from 'typeorm';
import type {
  ItemFailure as SweepFailure,
  ItemKey as BalanceKey,
  ItemRef as ClaimedBalance,
  MinedOutcome,
  RevertCategory,
  TrackedTx as InFlightRecord,
  TransferItem as DueBalance,
} from './adapter.js';

export type { BalanceKey, ClaimedBalance, DueBalance, SweepFailure };

const afterTheWaitSince = (since: string, atMost: string): string =>
  `now() + least(greatest(now() - ${since}, interval '1 minute'), interval '${atMost}')`;
const LOOK_AGAIN = afterTheWaitSince('b.waiting_since', '1 day');
/** `$2` is the reason of this failure. */
const AT_ONCE_THEN_LOOK_AGAIN = `CASE WHEN b.last_error IS DISTINCT FROM $2 THEN now() ELSE ${LOOK_AGAIN} END`;
/** `$1` are the versions of the transaction. */
const NEWEST_OF_THE_BATCH = `(SELECT max(waiting_since) FROM unswept_balances WHERE operator_tx_id = ANY($1::uuid[]))`;
const TRY_AGAIN: Readonly<Record<RevertCategory, string>> = {
  item_changed: AT_ONCE_THEN_LOOK_AGAIN,
  /** One time for the whole batch, as each transaction makes a busy chain busier and costs gas. */
  chain_busy: afterTheWaitSince(NEWEST_OF_THE_BATCH, '1 hour'),
};
/** A mined sweep is final by then on every network, and recorded if it moved money. */
const IN_AN_HOUR = `now() + interval '1 hour'`;
/** Each sweep that is mined costs gas, and a destination can make it fail on purpose. */
const SWEEP_AGAIN = `CASE WHEN b.attempts + 1 < ${String(FAILED_AFTER_TRIES)} THEN ${IN_AN_HOUR} END`;

export type SignedTransaction = Pick<
  OperatorTxEntity,
  'signerAddress' | 'rawTx' | 'txHash' | 'feeCap'
> &
  Partial<Pick<OperatorTxEntity, 'nonce' | 'validUntil'>>;

export type Inclusion = Omit<MinedOutcome, 'succeeded'>;

export function inclusionOf({ succeeded, revertReason, ...outcome }: MinedOutcome): Inclusion {
  return succeeded
    ? outcome
    : { ...outcome, revertReason: revertReason ?? 'The transaction failed' };
}

/** Only one of the transactions with the same nonce is mined, so the most expensive one counts. */
export async function readSpentToday(
  dataSource: DataSource,
  network: string,
  signerAddress: string,
): Promise<bigint> {
  const canonicalSigner = canonicalWatchAddressForFamily(familyFromNetwork(network), signerAddress);
  const [row] = await dataSource.query<{ readonly spent: string }[]>(
    `SELECT coalesce(sum(spent), 0)::text AS spent
     FROM (
       SELECT CASE WHEN nonce IS NULL THEN sum(fee_cap) ELSE max(fee_cap) END AS spent
       FROM operator_txs
       WHERE network = $1 AND signer_address = $2 AND status NOT IN ('expired', 'replaced')
         AND created_at >= date_trunc('day', now(), 'UTC')
       GROUP BY nonce
     ) AS per_nonce`,
    [network, canonicalSigner],
  );
  return BigInt(row?.spent ?? 0);
}

export class SweepStore {
  constructor(
    private readonly dataSource: DataSource,
    private readonly network: string,
    private readonly logger: StructuredLogger,
  ) {}

  /**
   * Fresh balances get 80% of the places and retried ones the rest, so that neither holds up the
   * other. `due` can hold thousands of rows, so the long columns are read only for the chosen ones.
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
         JOIN payments p USING (digest)
         WHERE b.operator_tx_id IS NULL AND b.next_attempt_at <= now()
           AND p.anchor = ANY($3::bytea[])
       ), chosen AS (
         SELECT digest, asset, threshold, next_attempt_at, waiting_since,
                CASE
                  WHEN attempts = 0 AND bucket_rank <= $5 THEN 0
                  WHEN attempts > 0 AND bucket_rank <= $6 THEN 1
                  ELSE 2
                END AS turn
         FROM due
         ORDER BY turn, next_attempt_at, waiting_since
         LIMIT $4
       )
       SELECT b.digest, b.asset, chosen.threshold::text, p.id_bytes AS "idBytes",
              p.deposit_address AS "depositAddress", p.destination, b.attempts,
              b.last_error AS "lastError", b.max_batch_size AS "maxBatchSize"
       FROM chosen JOIN unswept_balances b USING (digest, asset) JOIN payments p USING (digest)
       ORDER BY chosen.turn, chosen.next_attempt_at, chosen.waiting_since`,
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

  async hasDueOutside(
    thresholds: ReadonlyMap<string, bigint>,
    anchors: readonly Buffer[],
  ): Promise<boolean> {
    if (thresholds.size === 0) return false;
    const rows = await this.dataSource.query<{ readonly exists: boolean }[]>(
      `SELECT EXISTS (
         SELECT 1
         FROM unnest($1::text[], $2::numeric[]) AS worth (asset, threshold)
         JOIN unswept_balances b ON b.asset = worth.asset AND b.amount >= worth.threshold
         JOIN payments p USING (digest)
         WHERE p.network = $4
           AND b.operator_tx_id IS NULL
           AND b.next_attempt_at <= now()
           AND NOT (p.anchor = ANY($3::bytea[]))
       ) AS exists`,
      [[...thresholds.keys()], [...thresholds.values()].map(String), anchors, this.network],
    );
    return rows[0]?.exists === true;
  }

  listInFlight(): Promise<OperatorTxEntity[]> {
    return this.dataSource.getRepository(OperatorTxEntity).find({
      where: { network: this.network, status: In(['signed', 'broadcast']) },
      order: { createdAt: 'ASC' },
    });
  }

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

  async readInFlightLoad(
    signerAddress: string,
  ): Promise<{ readonly count: number; readonly feeCaps: bigint }> {
    const canonicalSigner = canonicalWatchAddressForFamily(
      familyFromNetwork(this.network),
      signerAddress,
    );
    const [row] = await this.dataSource.query<{ readonly count: string; readonly caps: string }[]>(
      `SELECT count(*)::text AS count, coalesce(sum(cap), 0)::text AS caps
       FROM (
         SELECT max(fee_cap) AS cap
         FROM operator_txs
         WHERE network = $1 AND signer_address = $2
           AND status IN ('signed', 'broadcast')
         GROUP BY COALESCE(nonce::text, id::text)
       ) AS active`,
      [this.network, canonicalSigner],
    );
    return { count: Number(row?.count ?? 0), feeCaps: BigInt(row?.caps ?? 0) };
  }

  async countExpiredReplacements(signerAddress: string, nonce: bigint): Promise<number> {
    const canonicalSigner = canonicalWatchAddressForFamily(
      familyFromNetwork(this.network),
      signerAddress,
    );
    const [row] = await this.dataSource.query<{ readonly count: string }[]>(
      `SELECT count(*)::text AS count
       FROM operator_txs
       WHERE network = $1 AND signer_address = $2
         AND nonce = $3 AND replaces_id IS NOT NULL AND status = 'expired'`,
      [this.network, canonicalSigner, nonce.toString(10)],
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

  async settle(versions: readonly InFlightRecord[], inclusion: Inclusion): Promise<void> {
    const { txHash, revertReason, revertCategory, itemFailures = [] } = inclusion;
    const status = revertReason === undefined ? 'included' : 'reverted';
    await this.change(digestsIn(versions), async (manager) => {
      await manager.query(
        `UPDATE operator_txs
         SET status = CASE WHEN tx_hash = $2 THEN $3 ELSE 'replaced' END, updated_at = now()
         WHERE id = ANY($1::uuid[])`,
        [idsOf(versions), txHash, status],
      );
      await releaseRecorded(manager, versions);
      if (revertReason !== undefined) {
        const claimed = await manager.query<BalanceKey[]>(
          `SELECT digest, asset FROM unswept_balances WHERE operator_tx_id = ANY($1::uuid[])`,
          [idsOf(versions)],
        );
        if (claimed.length > 1 && revertCategory !== 'chain_busy') {
          const released = unwrapReturningRows<BalanceKey>(
            await manager.query(
              `UPDATE unswept_balances
               SET operator_tx_id = NULL, mined_tx_id = NULL, last_error = $2, next_attempt_at = now()
               WHERE operator_tx_id = ANY($1::uuid[])
               RETURNING digest, asset`,
              [idsOf(versions), revertReason],
            ),
          );
          const nextCap = Math.ceil(released.length / 2);
          await applyBatchCap(manager, released, nextCap);
          this.logger.warn('sweep_bisected', {
            network: this.network,
            balances: released.length,
            next_batch_size: nextCap,
            reason: revertReason,
          });
        } else if (revertCategory !== undefined) {
          // `awaitRecord` would clear `b.last_error`, which decides whether to try again at once.
          await manager.query(
            `UPDATE unswept_balances AS b
             SET operator_tx_id = NULL,
                 mined_tx_id = NULL,
                 next_attempt_at = ${TRY_AGAIN[revertCategory]},
                 last_error = $2
             WHERE b.operator_tx_id = ANY($1::uuid[])`,
            [idsOf(versions), revertReason],
          );
        } else {
          const unrecorded = await awaitRecord(manager, versions);
          await this.countFailures(
            manager,
            unrecorded.map((balance) => ({ ...balance, reason: revertReason })),
            SWEEP_AGAIN,
          );
        }
      } else {
        await awaitRecord(manager, versions);
        await this.countFailures(manager, itemFailures, SWEEP_AGAIN);
      }
      await deleteEmptyBalances(manager, digestsIn(versions));
    });
    this.logger.info('sweep_mined', {
      network: this.network,
      tx_hash: txHash,
      status,
      reason: revertReason,
    });
  }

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

  /** After a reorg the next nonce can be a used one. All from there on are then under way again. */
  async reopen(signerAddress: string, nextNonce: bigint): Promise<boolean> {
    const canonicalSigner = canonicalWatchAddressForFamily(
      familyFromNetwork(this.network),
      signerAddress,
    );
    const dropped = await this.dataSource.getRepository(OperatorTxEntity).findBy({
      network: this.network,
      signerAddress: canonicalSigner,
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
  async expire(versions: readonly InFlightRecord[], reason: string): Promise<void> {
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
      await deleteEmptyBalances(manager, digestsOf(released));
    });
    for (const version of versions) this.log('warn', 'sweep_expired', version, { reason });
  }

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

  /** The first retry is at once, and `last_error` tells the adapter to offer a higher fee. */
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
               next_attempt_at = ${AT_ONCE_THEN_LOOK_AGAIN},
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

  async moveToBack(balances: readonly BalanceKey[]): Promise<void> {
    await this.reschedule(balances, `now() + balance.position * interval '1 microsecond'`);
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

  private withPaymentsLocked<T>(
    digests: readonly Buffer[],
    write: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    return this.dataSource.transaction(async (manager) => {
      await lockPayments(manager, digests);
      return write(manager);
    });
  }

  /** Built again from the same parts, a transaction keeps its hash and replaces the expired one. */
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
        signerAddress: canonicalWatchAddressForFamily(
          familyFromNetwork(this.network),
          transaction.signerAddress,
        ),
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
       JOIN transfers t
         ON t.network = o.network
        AND t.digest = b.digest
        AND t.asset = b.asset
        AND t.match = 'swept'
        AND t.status = 'confirmed'
        AND (t.tx_hash = o.tx_hash OR t.block_time >= o.created_at)
       WHERE o.id = ANY($1::uuid[])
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
