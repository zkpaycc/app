import type { Goal } from '@app/domain';
import type { EntityManager } from 'typeorm';
import type { PaymentEntity, TransferEntity } from './entities/index.js';

export interface CountedPayment {
  readonly payment: PaymentEntity;
  readonly goal: Goal | undefined;
  /** In the totals of the payment already. */
  readonly changed: readonly TransferEntity[];
}

interface PaidPayment {
  readonly digest: Buffer;
  readonly received: string;
  readonly lowest: bigint;
}

/**
 * Blocks become final in any order, so an older arrival can complete a payment, or show that it was
 * complete before the time that is stored.
 */
export async function updatePaidAt(
  manager: EntityManager,
  counted: readonly CountedPayment[],
): Promise<void> {
  const times = await readPaidAt(manager, counted.flatMap(toUndated));
  for (const { payment } of counted) {
    payment.paidAt = times.get(payment.digest.toString('hex')) ?? payment.paidAt;
  }
}

function toUndated({ payment, goal, changed }: CountedPayment): PaidPayment[] {
  const { digest, paidAt, receivedConfirmed: received } = payment;
  if (goal === undefined || BigInt(received) < goal.lowest) return [];
  const isDated = paidAt !== null && changed.every(({ blockTime }) => blockTime >= paidAt);
  return isDated ? [] : [{ digest, received, lowest: goal.lowest }];
}

/** Reads back from the newest arrival, so it costs nothing that many came before. */
async function readPaidAt(
  manager: EntityManager,
  paid: readonly PaidPayment[],
): Promise<ReadonlyMap<string, Date>> {
  if (paid.length === 0) return new Map();
  const rows = await manager.query<{ digest: Buffer; paidAt: Date }[]>(
    `SELECT paid.digest, completing.block_time AS "paidAt"
     FROM unnest($1::bytea[], $2::numeric[], $3::numeric[]) AS paid (digest, received, lowest),
          LATERAL (
            SELECT block_time
            FROM (
              SELECT block_time,
                     paid.received - sum(amount) OVER (
                       ORDER BY block_time DESC ROWS UNBOUNDED PRECEDING
                     ) AS received_before
              FROM transfers
              WHERE digest = paid.digest AND direction = 'in'
                AND match = 'expected' AND status = 'confirmed'
            ) AS arrival
            WHERE received_before < paid.lowest
            ORDER BY block_time DESC
            LIMIT 1
          ) AS completing`,
    [
      paid.map(({ digest }) => digest),
      paid.map(({ received }) => received),
      paid.map(({ lowest }) => lowest.toString(10)),
    ],
  );
  return new Map(rows.map(({ digest, paidAt }) => [digest.toString('hex'), paidAt]));
}
