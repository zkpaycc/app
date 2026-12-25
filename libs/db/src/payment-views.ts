import { projectPayment, type PayerPaymentProjection } from '@app/domain';
import type { EntityManager } from 'typeorm';
import { TransferEntity, type PaymentEntity } from './entities/index.js';

/** Keeps the view of a busy payment small. All arrivals are in its events. */
export const MAX_LISTED_TRANSFERS = 20;

export interface ViewedPayment {
  readonly payment: PaymentEntity;
  readonly view: PayerPaymentProjection;
}

export async function viewPayments(
  manager: EntityManager,
  payments: readonly PaymentEntity[],
): Promise<ViewedPayment[]> {
  if (payments.length === 0) return [];
  const listed = await listNewestTransfers(
    manager,
    payments.map(({ digest }) => digest),
  );
  const byPayment = Map.groupBy(listed, ({ digest }) => digest?.toString('hex'));
  return payments.map((payment) => {
    const transfers = byPayment.get(payment.digest.toString('hex')) ?? [];
    const view = projectPayment(payment, {
      arrivals: transfers.filter(({ direction }) => direction === 'in'),
      sweeps: transfers.filter(({ direction }) => direction === 'sweep'),
    });
    return { payment, view };
  });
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
            WHERE digest = payment.digest AND direction = 'in' AND match <> 'internal'
            ORDER BY block_time DESC LIMIT :limit)
           UNION ALL
           (SELECT id FROM transfers
            WHERE digest = payment.digest AND direction = 'sweep' AND status = 'confirmed'
            ORDER BY block_time DESC LIMIT :limit)
         ) AS newest
       )`,
      { digests, limit: MAX_LISTED_TRANSFERS },
    )
    .getMany();
}
