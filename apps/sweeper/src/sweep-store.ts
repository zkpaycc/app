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
import type { BroadcastResult } from './broadcast.js';

const RETRY_REFUSED_AFTER_SECONDS = 60;
/** After as long as the balance has waited so far, from a minute to a day. */
const LOOK_AGAIN = `now() + least(greatest(now() - b.waiting_since, interval '1 minute'), interval '1 day')`;
/** A mined sweep is final by then on every network, and recorded if it moved money. */
const IN_AN_HOUR = `now() + interval '1 hour'`;
/** Each sweep that is mined costs gas, and a destination can make it fail on purpose. */
const SWEEP_AGAIN = `CASE WHEN b.attempts + 1 < ${String(FAILED_AFTER_TRIES)} THEN ${IN_AN_HOUR} END`;

export interface DueBalance {
  readonly digest: Buffer;
  readonly asset: string;
  readonly threshold: bigint;
  readonly idBytes: Buffer;
  readonly depositAddress: string;
  readonly destination: Buffer;
  readonly attempts: number;
  readonly lastError: string | null;
}

export type BalanceKey = Pick<DueBalance, 'digest' | 'asset'>;

export interface SweepFailure extends BalanceKey {
  readonly reason: string;
}

export type ClaimedBalance = BalanceKey & Pick<DueBalance, 'depositAddress'>;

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
 * A transaction is stored before it is sent, together with its claim on the balances it sweeps. So
 * a crash loses no transaction, and no balance is swept twice at the same time.
 */
export class SweepStore {
  constructor(
    private readonly dataSource: DataSource,
    private readonly network: string,
    private readonly logger: StructuredLogger,
  ) {}

  /** Reads the index alone for all that is due, and the tables only for those whose turn it is. */
  async listDue(query: {
    readonly thresholds: ReadonlyMap<string, bigint>;
    readonly anchors: readonly Buffer[];
    readonly limit: number;
  }): Promise<DueBalance[]> {
    const rows = await this.dataSource.query<(DueBalance & { readonly threshold: string })[]>(
      `WITH due AS (
         SELECT b.digest, b.asset, worth.threshold, b.next_attempt_at, b.waiting_since
         FROM unnest($1::text[], $2::numeric[]) AS worth (asset, threshold)
         JOIN unswept_balances b ON b.asset = worth.asset AND b.amount >= worth.threshold
         WHERE b.operator_tx_id IS NULL AND b.next_attempt_at <= now()
         ORDER BY b.next_attempt_at, b.waiting_since
       )
       SELECT b.digest, b.asset, due.threshold::text, p.id_bytes AS "idBytes",
              p.deposit_address AS "depositAddress", p.destination, b.attempts,
              b.last_error AS "lastError"
       FROM due JOIN unswept_balances b USING (digest, asset) JOIN payments p USING (digest)
       WHERE p.anchor = ANY($3::bytea[])
       ORDER BY due.next_attempt_at, due.waiting_since
       LIMIT $4`,
      [
        [...query.thresholds.keys()],
        [...query.thresholds.values()].map(String),
        query.anchors,
        query.limit,
      ],
    );
    return rows.map((row) => ({ ...row, threshold: BigInt(row.threshold) }));
  }

  listInFlight(): Promise<OperatorTxEntity[]> {
    return this.dataSource.getRepository(OperatorTxEntity).find({
      where: { network: this.network, status: In(['signed', 'broadcast']) },
      order: { createdAt: 'ASC' },
    });
  }

  async listPaymentIds({ digests }: OperatorTxEntity): Promise<Buffer[]> {
    const payments = await this.dataSource
      .getRepository(PaymentEntity)
      .find({ select: { idBytes: true }, where: { digest: In(digests) } });
    return payments.map(({ idBytes }) => idBytes);
  }

  listClaimed(versions: readonly OperatorTxEntity[]): Promise<ClaimedBalance[]> {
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
      const operatorTx = await this.insert(manager, { ...transaction, digests });
      await claim(manager, operatorTx, balances);
      return operatorTx;
    });
    this.log('info', 'sweep_signed', stored, { balances: balances.length });
    return stored;
  }

  async reserveReplacement(
    transaction: SignedTransaction,
    { id, digests }: OperatorTxEntity,
  ): Promise<OperatorTxEntity> {
    const stored = await this.insert(this.dataSource.manager, {
      ...transaction,
      digests,
      replacesId: id,
    });
    this.log('info', 'sweep_replacement_signed', stored);
    return stored;
  }

  /** Until it is clear whether a node took the transaction, it counts as under way. */
  async recordReception(transaction: OperatorTxEntity, result: BroadcastResult): Promise<void> {
    if (result.reception === 'refused') {
      await this.expire([transaction], result.reason, RETRY_REFUSED_AFTER_SECONDS);
    } else if (result.reception === 'unclear') {
      this.log('warn', 'sweep_not_accepted', transaction, { reason: result.reason });
    } else {
      await this.dataSource.query(
        `UPDATE operator_txs SET status = 'broadcast', broadcast_at = now(), updated_at = now()
         WHERE id = $1 AND status = 'signed'`,
        [transaction.id],
      );
    }
  }

  /**
   * The monitor tells what the transaction moved, once it is final. A balance that is still there
   * later is swept again.
   */
  async settle(versions: readonly OperatorTxEntity[], inclusion: Inclusion): Promise<void> {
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
    versions: readonly OperatorTxEntity[],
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
      .values({ ...transaction, network: this.network, purpose: 'sweep', status: 'signed' })
      .orUpdate(
        ['raw_tx', 'status', 'broadcast_at', 'created_at', 'updated_at'],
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
    { txHash, nonce }: OperatorTxEntity,
    details: Readonly<Record<string, unknown>> = {},
  ): void {
    this.logger[level](message, { network: this.network, tx_hash: txHash, nonce, ...details });
  }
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
  versions: readonly OperatorTxEntity[],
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
  versions: readonly OperatorTxEntity[],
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

function digestsIn(versions: readonly OperatorTxEntity[]): Buffer[] {
  return versions.flatMap(({ digests }) => digests);
}

function idsOf(versions: readonly OperatorTxEntity[]): string[] {
  return versions.map(({ id }) => id);
}
