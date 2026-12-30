import {
  openDeliveries,
  receiverOf,
  unwrapReturningRows,
  type EventEntity,
  type WebhookEndpointEntity,
} from '@app/db';
import { INTERNAL_STATE_CHANGED_EVENT } from '@app/domain';
import type { DataSource, EntityManager } from 'typeorm';

export type HandedOutEvent = Pick<EventEntity, 'seq' | 'id' | 'type' | 'digest'>;

type Target = Pick<WebhookEndpointEntity, 'id' | 'merchantId' | 'url'> & {
  readonly eventSeq: string;
};

export async function handOutEvents(
  dataSource: DataSource,
  limit: number,
): Promise<HandedOutEvent[]> {
  return dataSource.transaction(async (manager) => {
    const events = await markEvents(manager, limit);
    const targets = await listTargets(manager, events);
    await openDeliveries(
      manager,
      targets.map(({ eventSeq, ...endpoint }) => ({
        eventSeq,
        endpointId: endpoint.id,
        receiver: receiverOf(endpoint),
      })),
    );
    return events;
  });
}

async function markEvents(manager: EntityManager, limit: number): Promise<HandedOutEvent[]> {
  return unwrapReturningRows<HandedOutEvent>(
    await manager.query(
      `UPDATE events SET fanned_out_at = now()
       WHERE seq = ANY(ARRAY(
         SELECT seq FROM events WHERE fanned_out_at IS NULL
         ORDER BY seq LIMIT $1 FOR UPDATE SKIP LOCKED))
       RETURNING seq, id, type, digest`,
      [limit],
    ),
  );
}

/** Locks the endpoints, as whoever deletes or disables one closes only the deliveries they see. */
async function listTargets(
  manager: EntityManager,
  events: readonly HandedOutEvent[],
): Promise<Target[]> {
  if (events.length === 0) return [];
  return manager.query<Target[]>(
    `SELECT e.seq AS "eventSeq", w.id, w.merchant_id AS "merchantId", w.url
     FROM events e
     JOIN webhook_endpoints w ON (
       w.payment_digest = e.digest
       OR (
         w.merchant_id = e.merchant_id
         AND NOT EXISTS (
           SELECT 1 FROM webhook_endpoints o
           WHERE o.payment_digest = e.digest
             AND o.deleted_at IS NULL
         )
       )
     )
     WHERE e.seq = ANY($1) AND e.type <> $2
       AND w.deleted_at IS NULL AND w.status IN ('active', 'failing')
       AND (w.types IS NULL OR e.type = ANY(w.types))
     FOR SHARE OF w`,
    [events.map(({ seq }) => seq), INTERNAL_STATE_CHANGED_EVENT],
  );
}
