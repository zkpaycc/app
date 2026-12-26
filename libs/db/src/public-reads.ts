import type { EntityManager } from 'typeorm';
import { PaymentEntity } from './entities/index.js';

export interface FoundArrival {
  readonly network: string;
  readonly txHash: string;
  readonly source: string;
  readonly asset: string;
  readonly amount: string;
  readonly status: string;
  readonly paymentRef: string | null;
  readonly paymentStatus: string | null;
  readonly paymentNetwork: string | null;
}

export function findPayment(manager: EntityManager, digest: Buffer): Promise<PaymentEntity | null> {
  return manager.findOneBy(PaymentEntity, { digest });
}

/** A transaction hash is public, so this names payments by their short code and never by their id. */
export function findArrivals(
  manager: EntityManager,
  network: string,
  txHash: string,
): Promise<FoundArrival[]> {
  return manager.query<FoundArrival[]>(
    `SELECT t.network, t.tx_hash AS "txHash", t.source, t.asset, t.amount::text AS amount, t.status,
            p.ref AS "paymentRef", p.status AS "paymentStatus", p.network AS "paymentNetwork"
     FROM transfers t
     LEFT JOIN payments p USING (digest)
     WHERE t.network = $1 AND t.tx_hash = $2 AND t.direction = 'in'
     ORDER BY t.id`,
    [network, txHash],
  );
}
