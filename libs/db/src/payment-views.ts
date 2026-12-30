import { projectPayment, type PayerPaymentProjection } from '@app/domain';
import type { EntityManager } from 'typeorm';
import { TransferEntity, type PaymentEntity } from './entities/index.js';

const MAX_LISTED_TRANSFERS = 20;

export interface ViewedPayment {
  readonly payment: PaymentEntity;
  readonly view: PayerPaymentProjection;
}

export async function viewPayments(
  manager: EntityManager,
  payments: readonly PaymentEntity[],
): Promise<ViewedPayment[]> {
  if (payments.length === 0) return [];
  const [listed, retiredAt] = await Promise.all([
    listNewestTransfers(
      manager,
      payments.map(({ digest }) => digest),
    ),
    readDestinationRetiredAt(manager, payments),
  ]);
  const byPayment = Map.groupBy(listed, ({ digest }) => digest?.toString('hex'));
  return payments.map((payment) => ({
    payment,
    view: projectPayment(
      payment,
      byPayment.get(payment.digest.toString('hex')) ?? [],
      payment.merchantId === null
        ? null
        : (retiredAt.get(retiredKey(payment.merchantId, payment.network, payment.destination)) ??
          null),
    ),
  }));
}

async function readDestinationRetiredAt(
  manager: EntityManager,
  payments: readonly PaymentEntity[],
): Promise<Map<string, Date>> {
  const unique = new Map<string, { merchantId: string; network: string; destination: Buffer }>();
  for (const payment of payments) {
    if (payment.merchantId === null) continue;
    unique.set(retiredKey(payment.merchantId, payment.network, payment.destination), {
      merchantId: payment.merchantId,
      network: payment.network,
      destination: payment.destination,
    });
  }
  if (unique.size === 0) return new Map();
  const entries = [...unique.values()];
  const rows = await manager.query<
    { merchantId: string; network: string; destination: Buffer; updatedAt: Date }[]
  >(
    `SELECT d.merchant_id AS "merchantId", d.network, d.destination, d.updated_at AS "updatedAt"
     FROM unnest($1::uuid[], $2::text[], $3::bytea[]) AS p (merchant_id, network, destination)
     JOIN destinations d
       ON d.merchant_id = p.merchant_id
      AND d.network = p.network
      AND d.destination = p.destination
      AND d.status = 'retired'`,
    [
      entries.map((e) => e.merchantId),
      entries.map((e) => e.network),
      entries.map((e) => e.destination),
    ],
  );
  return new Map(
    rows.map((row) => [retiredKey(row.merchantId, row.network, row.destination), row.updatedAt]),
  );
}

function retiredKey(merchantId: string, network: string, destination: Buffer): string {
  return `${merchantId}\0${network}\0${destination.toString('hex')}`;
}

function listNewestTransfers(
  manager: EntityManager,
  digests: readonly Buffer[],
): Promise<TransferEntity[]> {
  return manager
    .createQueryBuilder(TransferEntity, 't')
    .where(
      `t.id IN (
         SELECT newest.id FROM unnest(:digests::bytea[]) AS payment (digest)
         CROSS JOIN LATERAL (
           (SELECT id FROM transfers
            WHERE digest = payment.digest AND direction = 'in'
            ORDER BY block_time DESC, id DESC LIMIT :limit)
           UNION ALL
           (SELECT id FROM transfers
            WHERE digest = payment.digest AND direction = 'sweep' AND status = 'confirmed'
            ORDER BY block_time DESC, id DESC LIMIT :limit)
         ) AS newest
       )`,
      { digests, limit: MAX_LISTED_TRANSFERS },
    )
    .getMany();
}
