import type { DeliveryKey, EventEntity } from '@app/db';
import type { EntityManager } from 'typeorm';
import type { Lane } from './lanes.js';

export interface DueReceiver {
  readonly lane: Lane;
  readonly receiver: string;
  readonly due: number;
}

export type SentEvent = Pick<EventEntity, 'id' | 'type' | 'createdAt' | 'data'>;

export interface TakenDelivery extends DeliveryKey {
  readonly attempt: number;
  readonly isLast: boolean;
  readonly isPing: boolean;
  readonly url: string;
  readonly event: SentEvent;
}

const LANE_OF_DELIVERY = `CASE WHEN d.ping_url IS NOT NULL THEN 'pings'
       WHEN w.merchant_id IS NULL THEN 'inline'
       WHEN w.failing_since IS NULL THEN 'answering'
       ELSE 'failing' END`;

/** Those with the fewest first, so that no backlog keeps them out. */
export async function listDueReceivers(
  manager: EntityManager,
  perLane: number,
): Promise<DueReceiver[]> {
  return manager.query<DueReceiver[]>(
    `SELECT lane, receiver, due
     FROM (
       SELECT *, row_number() OVER (PARTITION BY lane ORDER BY due, since) AS place
       FROM (
         SELECT ${LANE_OF_DELIVERY} AS lane, d.receiver, d.due, d.since
         FROM (
           SELECT receiver, any_value(endpoint_id) AS endpoint_id, any_value(ping_url) AS ping_url,
                  count(*)::integer AS due, min(next_attempt_at) AS since
           FROM webhook_deliveries
           WHERE next_attempt_at <= now()
           GROUP BY receiver
         ) d
         JOIN webhook_endpoints w ON w.id = d.endpoint_id
       ) waiting
     ) ranked
     WHERE place <= $1
     ORDER BY place`,
    [perLane],
  );
}

/** It is due again once this attempt must have ended, so whoever takes it may crash. */
export async function takeDelivery(
  manager: EntityManager,
  lane: Lane,
  receiver: string,
): Promise<TakenDelivery | null> {
  const [taken] = await manager.query<(Omit<TakenDelivery, 'event'> & SentEvent)[]>(
    `WITH next AS (
       SELECT d.event_seq, d.endpoint_id, coalesce(d.ping_url, w.url) AS url
       FROM webhook_deliveries d JOIN webhook_endpoints w ON w.id = d.endpoint_id
       WHERE ${LANE_OF_DELIVERY} = $1 AND d.receiver = $2 AND d.next_attempt_at <= now()
       ORDER BY d.next_attempt_at LIMIT 1
       FOR UPDATE OF d SKIP LOCKED
     ), taken AS (
       UPDATE webhook_deliveries d
       SET attempts = attempts + 1,
           next_attempt_at = now() + (0.8 + 0.4 * random())
             * least(interval '30 seconds' * 2 ^ (attempts - attempts_before_resend), interval '6 hours')
       FROM next
       WHERE d.event_seq = next.event_seq AND d.endpoint_id = next.endpoint_id
       RETURNING d.*, next.url
     )
     SELECT event_seq AS "eventSeq", endpoint_id AS "endpointId", attempts AS attempt, url,
            ping_url IS NOT NULL AS "isPing",
            ping_url IS NOT NULL OR next_attempt_at > gives_up_at AS "isLast",
            e.id, e.type, e.created_at AS "createdAt", e.data
     FROM taken JOIN events e ON e.seq = event_seq`,
    [lane, receiver],
  );
  if (taken === undefined) return null;
  const { id, type, createdAt, data, ...delivery } = taken;
  return { ...delivery, event: { id, type, createdAt, data } };
}

export async function giveBackDelivery(
  manager: EntityManager,
  { eventSeq, endpointId, attempt }: TakenDelivery,
): Promise<void> {
  await manager.query(
    `UPDATE webhook_deliveries SET attempts = attempts - 1, next_attempt_at = now()
     WHERE event_seq = $1 AND endpoint_id = $2 AND attempts = $3 AND attempts_before_resend < $3
       AND next_attempt_at IS NOT NULL`,
    [eventSeq, endpointId, attempt],
  );
}
