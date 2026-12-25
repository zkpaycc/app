import type { EntityManager } from 'typeorm';
import type { PaymentEntity, TransferEntity } from './entities/index.js';

export interface ForwardedTotal {
  readonly netAmount: string;
  readonly feeAmount: string;
  readonly lastAt: Date;
}

/**
 * The wallet that a sweep paid, on the network of the sweep. That can be another network than the one
 * of the payment, because the deposit address and the wallet exist on every network of a family.
 */
export const SWEPT_TO = `t.network || substr(p.destination_caip10, length(p.network) + 1)`;

/**
 * Adds final sweeps to what their transactions brought each merchant. The payments have to be locked,
 * and each sweep has to be passed exactly once.
 */
export async function recordForwards(
  manager: EntityManager,
  confirmed: readonly TransferEntity[],
): Promise<void> {
  const sweeps = confirmed.filter(({ match }) => match === 'swept');
  if (sweeps.length === 0) return;
  await manager.query(
    `WITH sweep AS (
       SELECT p.merchant_id, p.livemode, t.tx_hash, t.asset, ${SWEPT_TO} AS destination,
              t.from_address, t.block_time, t.amount, t.fee_amount
       FROM transfers t
       JOIN payments p USING (digest)
       WHERE t.id = ANY($1::bigint[]) AND p.merchant_id IS NOT NULL
     )
     INSERT INTO forwards AS f (
       merchant_id, livemode, tx_hash, asset, destination,
       swept_by, block_time, net_amount, fee_amount
     )
     SELECT merchant_id, livemode, tx_hash, asset, destination,
            min(from_address), min(block_time), sum(amount), sum(fee_amount)
     FROM sweep
     GROUP BY merchant_id, livemode, tx_hash, asset, destination
     ORDER BY merchant_id, tx_hash, asset, destination
     ON CONFLICT (merchant_id, tx_hash, asset, destination) DO UPDATE
     SET net_amount = f.net_amount + EXCLUDED.net_amount,
         fee_amount = f.fee_amount + EXCLUDED.fee_amount`,
    [sweeps.map(({ id }) => id)],
  );
}

/** What was forwarded of each payment in its own asset, by the hex of its digest. */
export async function sumForwards(
  manager: EntityManager,
  payments: readonly PaymentEntity[],
): Promise<ReadonlyMap<string, ForwardedTotal>> {
  if (payments.length === 0) return new Map();
  const rows = await manager.query<(ForwardedTotal & { readonly digest: string })[]>(
    `SELECT encode(p.digest, 'hex') AS digest, sum(t.amount)::text AS "netAmount",
            sum(t.fee_amount)::text AS "feeAmount", max(t.block_time) AS "lastAt"
     FROM payments p
     JOIN transfers t ON t.digest = p.digest AND t.asset = p.asset
     WHERE p.digest = ANY($1::bytea[])
       AND t.direction = 'sweep' AND t.status = 'confirmed' AND t.match = 'swept'
     GROUP BY p.digest`,
    [payments.map(({ digest }) => digest)],
  );
  return new Map(rows.map((row) => [row.digest, row]));
}
