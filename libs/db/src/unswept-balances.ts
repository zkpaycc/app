import type { EntityManager } from 'typeorm';
import type { TransferEntity } from './entities/index.js';

/** With so many failed tries in a row, a payment shows that we cannot forward it. */
export const FAILED_AFTER_TRIES = 3;

export interface UnsweptFacts {
  readonly digest: Buffer;
  readonly is_unswept: boolean;
  readonly is_refused: boolean;
  readonly is_being_swept: boolean;
  readonly has_forward_failed: boolean;
}

interface TouchedBalance {
  readonly digest: Buffer;
  readonly asset: string;
  readonly arrived: string;
  readonly is_swept: boolean;
  /** A sweep is known from the same block or a later one. */
  readonly has_later_sweep: boolean;
}

/**
 * The payments have to be locked. Money on another network than its payment stays out, as no sweep
 * of ours moves it.
 */
export async function updateUnsweptBalances(
  manager: EntityManager,
  confirmed: readonly TransferEntity[],
): Promise<void> {
  if (confirmed.length === 0) return;
  const touched = await listTouchedBalances(manager, confirmed);
  await addArrivals(
    manager,
    touched.filter((balance) => !balance.has_later_sweep),
  );
  const recounted = touched.filter((balance) => balance.has_later_sweep);
  await recount(manager, recounted);
  await startOver(
    manager,
    touched.filter((balance) => balance.is_swept),
  );
  await deleteEmptyBalances(
    manager,
    recounted.map(({ digest }) => digest),
  );
}

export async function readUnsweptFacts(
  manager: EntityManager,
  digests: readonly Buffer[],
): Promise<ReadonlyMap<string, UnsweptFacts>> {
  const rows = await manager.query<UnsweptFacts[]>(
    `SELECT b.digest,
            bool_or(b.asset = p.asset AND b.amount > 0) AS is_unswept,
            bool_or(b.is_refused) AS is_refused,
            bool_or(b.operator_tx_id IS NOT NULL OR b.attempts > 0 AND b.last_error IS NULL)
              AS is_being_swept,
            bool_or(b.attempts >= $2 AND b.last_error IS NOT NULL) AS has_forward_failed
     FROM unswept_balances b JOIN payments p USING (digest)
     WHERE b.digest = ANY($1::bytea[])
     GROUP BY b.digest`,
    [digests, FAILED_AFTER_TRIES],
  );
  return new Map(rows.map((row) => [row.digest.toString('hex'), row]));
}

export async function deleteEmptyBalances(
  manager: EntityManager,
  digests: readonly Buffer[],
): Promise<void> {
  if (digests.length === 0) return;
  await manager.query(
    `DELETE FROM unswept_balances
     WHERE digest = ANY($1::bytea[]) AND amount = 0 AND NOT is_refused AND operator_tx_id IS NULL`,
    [digests],
  );
}

/** Blocks become final in any order, so a sweep can be known before the money it took. */
function listTouchedBalances(
  manager: EntityManager,
  confirmed: readonly TransferEntity[],
): Promise<TouchedBalance[]> {
  return manager.query<TouchedBalance[]>(
    `SELECT t.digest, t.asset, sum(t.amount)::text AS arrived,
            bool_or(t.match = 'swept') AS is_swept,
            bool_or(t.direction = 'sweep' OR EXISTS (
              SELECT FROM transfers s
              WHERE s.digest = t.digest AND s.direction = 'sweep' AND s.status = 'confirmed'
                AND s.asset = t.asset AND s.block_time >= t.block_time
                AND s.block_number >= t.block_number
            )) AS has_later_sweep
     FROM transfers t
     JOIN payments p USING (digest, network)
     WHERE t.id = ANY($1::bigint[]) AND t.match <> 'internal'
     GROUP BY t.digest, t.asset`,
    [confirmed.map(({ id }) => id)],
  );
}

/** After a failed try an arrival changes only the amount, as anyone can send dust. */
async function addArrivals(
  manager: EntityManager,
  balances: readonly TouchedBalance[],
): Promise<void> {
  if (balances.length === 0) return;
  await manager.query(
    `INSERT INTO unswept_balances AS b (digest, asset, amount)
     SELECT * FROM unnest($1::bytea[], $2::text[], $3::numeric[])
     ON CONFLICT (digest, asset) DO UPDATE
     SET amount = b.amount + EXCLUDED.amount,
         waiting_since = CASE WHEN b.attempts = 0 THEN now() ELSE b.waiting_since END,
         next_attempt_at = CASE WHEN b.attempts = 0 THEN now() ELSE b.next_attempt_at END`,
    [...keysOf(balances), balances.map(({ arrived }) => arrived)],
  );
}

/**
 * A sweep can take money that was never recorded. The balance then stays at zero instead of falling
 * below it, so that money arriving later still counts in full.
 */
async function recount(manager: EntityManager, balances: readonly TouchedBalance[]): Promise<void> {
  if (balances.length === 0) return;
  await manager.query(
    `WITH history AS (
       SELECT digest, asset, block_number, match, change,
              sum(change) OVER (
                PARTITION BY digest, asset ORDER BY block_number, direction, id
              ) AS total
       FROM unnest($1::bytea[], $2::text[]) AS balance (digest, asset)
       JOIN transfers USING (digest, asset),
            LATERAL (SELECT CASE match WHEN 'swept' THEN -amount - fee_amount
                                       WHEN 'deferred' THEN 0
                                       ELSE amount END AS change)
       WHERE status = 'confirmed' AND match <> 'internal'
     ),
     balance AS (
       SELECT digest, asset,
              sum(change) - least(min(total), 0) AS amount,
              coalesce(max(block_number) FILTER (WHERE match = 'swept'), -1) AS swept_block,
              coalesce(max(block_number) FILTER (WHERE match = 'deferred'), -1) AS refused_block
       FROM history
       GROUP BY digest, asset
     )
     INSERT INTO unswept_balances (digest, asset, amount, is_refused)
     SELECT digest, asset, amount,
            refused_block > swept_block OR refused_block = swept_block AND amount > 0
     FROM balance
     ON CONFLICT (digest, asset) DO UPDATE
     SET amount = EXCLUDED.amount, is_refused = EXCLUDED.is_refused`,
    keysOf(balances),
  );
}

async function startOver(
  manager: EntityManager,
  balances: readonly TouchedBalance[],
): Promise<void> {
  if (balances.length === 0) return;
  await manager.query(
    `UPDATE unswept_balances AS b
     SET waiting_since = now(), attempts = 0, next_attempt_at = now(), last_error = NULL
     FROM unnest($1::bytea[], $2::text[]) AS balance (digest, asset)
     WHERE b.digest = balance.digest AND b.asset = balance.asset`,
    keysOf(balances),
  );
}

function keysOf(balances: readonly TouchedBalance[]): [Buffer[], string[]] {
  return [balances.map(({ digest }) => digest), balances.map(({ asset }) => asset)];
}
