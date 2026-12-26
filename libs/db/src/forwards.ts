import type { EntityManager } from 'typeorm';
import type { PaymentEntity } from './entities/index.js';

export interface ForwardedTotal {
  readonly netAmount: string;
  readonly feeAmount: string;
  readonly lastAt: Date;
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
