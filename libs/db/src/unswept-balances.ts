import type { EntityManager } from 'typeorm';
import type { TransferEntity } from './entities/index.js';

interface TouchedBalance {
  readonly digest: Buffer;
  readonly asset: string;
  readonly network: string;
  readonly arrived: string;
  readonly is_swept: boolean;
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
    touched.filter((balance) => !balance.is_swept),
  );
  await recount(
    manager,
    touched.filter((balance) => balance.is_swept),
  );
}

/**
 * Blocks become final in any order, so a sweep can be known before the money it took. `is_swept` is
 * set when a sweep is among the transfers, or is known from the same block or a later one.
 */
function listTouchedBalances(
  manager: EntityManager,
  confirmed: readonly TransferEntity[],
): Promise<TouchedBalance[]> {
  return manager.query<TouchedBalance[]>(
    `SELECT t.digest, t.asset, t.network, sum(t.amount)::text AS arrived,
            bool_or(t.direction = 'sweep' OR EXISTS (
              SELECT FROM transfers s
              WHERE s.digest = t.digest AND s.direction = 'sweep' AND s.status = 'confirmed'
                AND s.asset = t.asset AND s.block_time >= t.block_time
                AND s.block_number >= t.block_number
            )) AS is_swept
     FROM transfers t
     JOIN payments p USING (digest, network)
     WHERE t.id = ANY($1::bigint[]) AND t.match <> 'internal'
     GROUP BY t.digest, t.asset, t.network`,
    [confirmed.map(({ id }) => id)],
  );
}

async function addArrivals(
  manager: EntityManager,
  balances: readonly TouchedBalance[],
): Promise<void> {
  if (balances.length === 0) return;
  await manager.query(
    `INSERT INTO unswept_balances (digest, asset, network, amount)
     SELECT * FROM unnest($1::bytea[], $2::text[], $3::text[], $4::numeric[])
     ON CONFLICT (digest, asset) DO UPDATE SET amount = unswept_balances.amount + EXCLUDED.amount`,
    [...keysOf(balances), balances.map(({ network }) => network), balances.map(({ arrived }) => arrived)],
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
       SELECT digest, asset, network, block_number, match, change,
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
       SELECT digest, asset, network,
              sum(change) - least(min(total), 0) AS amount,
              max(block_number) FILTER (WHERE match = 'swept') AS swept_block,
              max(block_number) FILTER (WHERE match = 'deferred') AS refused_block
       FROM history
       GROUP BY digest, asset, network
     )
     INSERT INTO unswept_balances (digest, asset, network, amount, refused_block)
     SELECT digest, asset, network, amount,
            CASE WHEN refused_block > coalesce(swept_block, -1)
                   OR refused_block = swept_block AND amount > 0
                 THEN refused_block END
     FROM balance
     ON CONFLICT (digest, asset) DO UPDATE
     SET amount = EXCLUDED.amount, refused_block = EXCLUDED.refused_block`,
    keysOf(balances),
  );
  await manager.query(
    `DELETE FROM unswept_balances
     USING unnest($1::bytea[], $2::text[]) AS balance (digest, asset)
     WHERE unswept_balances.digest = balance.digest AND unswept_balances.asset = balance.asset
       AND amount = 0 AND refused_block IS NULL`,
    keysOf(balances),
  );
}

function keysOf(balances: readonly TouchedBalance[]): [Buffer[], string[]] {
  return [balances.map(({ digest }) => digest), balances.map(({ asset }) => asset)];
}
