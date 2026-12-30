import type { DeliveryKey, EventEntity } from '@app/db';
import type { EntityManager } from 'typeorm';
import type { Lane } from './lanes.js';
import { DEFAULT_MAX_ATTEMPTS, RETRY_BACKOFF_SQL } from './retry-policy.js';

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
       WHEN w.failing_since IS NOT NULL THEN 'failing'
       WHEN w.merchant_id IS NULL THEN 'inline'
       ELSE 'answering' END`;

export async function listDueReceivers(
  manager: EntityManager,
  perLane: number,
): Promise<DueReceiver[]> {
  return manager.query<DueReceiver[]>(
    `SELECT lane, receiver, due
     FROM (
       SELECT lane, receiver, due,
              row_number() OVER (
                PARTITION BY lane
                ORDER BY CASE WHEN lane = 'failing' THEN tried_at END ASC NULLS FIRST,
                         due,
                         since
              ) AS place
       FROM (
         SELECT ${LANE_OF_DELIVERY} AS lane, d.receiver,
                count(*)::integer AS due,
                min(d.next_attempt_at) AS since,
                max(w.tried_at) AS tried_at
         FROM webhook_deliveries d
         JOIN webhook_endpoints w ON w.id = d.endpoint_id
         WHERE d.next_attempt_at <= now()
           AND w.deleted_at IS NULL
           AND (d.ping_url IS NOT NULL OR w.status IN ('active', 'failing'))
         GROUP BY 1, 2
       ) waiting
     ) ranked
     WHERE place <= $1
     ORDER BY place`,
    [perLane],
  );
}

export async function takeDelivery(
  manager: EntityManager,
  lane: Lane,
  receiver: string,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
): Promise<TakenDelivery | null> {
  const [taken] = await manager.query<(Omit<TakenDelivery, 'event'> & SentEvent)[]>(
    `WITH next AS (
       SELECT d.event_seq, d.endpoint_id, coalesce(d.ping_url, w.url) AS url,
              d.ping_url IS NOT NULL AS is_ping,
              w.status AS endpoint_status
       FROM webhook_deliveries d JOIN webhook_endpoints w ON w.id = d.endpoint_id
       WHERE ${LANE_OF_DELIVERY} = $1 AND d.receiver = $2 AND d.next_attempt_at <= now()
         AND w.deleted_at IS NULL
         AND (d.ping_url IS NOT NULL OR w.status IN ('active', 'failing'))
       ORDER BY d.next_attempt_at LIMIT 1
       FOR UPDATE OF d SKIP LOCKED
     ), tried AS (
       UPDATE webhook_endpoints w
       SET tried_at = now()
       WHERE w.id IN (
         SELECT w2.id FROM webhook_endpoints w2
         JOIN next ON next.endpoint_id = w2.id
         WHERE next.is_ping = false AND $1 = 'failing'
         FOR NO KEY UPDATE OF w2 SKIP LOCKED
       )
     ), taken AS (
       UPDATE webhook_deliveries d
       SET attempts = attempts + 1,
           next_attempt_at = now() + (0.8 + 0.4 * random()) * (${RETRY_BACKOFF_SQL})
       FROM next
       WHERE d.event_seq = next.event_seq AND d.endpoint_id = next.endpoint_id
       RETURNING d.*, next.url, next.endpoint_status
     )
     SELECT event_seq AS "eventSeq", endpoint_id AS "endpointId", attempts AS attempt, url,
            ping_url IS NOT NULL AS "isPing",
            ping_url IS NOT NULL
              OR endpoint_status = 'failing'
              OR (attempts - attempts_before_resend) >= $3
              OR next_attempt_at > gives_up_at AS "isLast",
            e.id, e.type, e.created_at AS "createdAt", e.data
     FROM taken JOIN events e ON e.seq = event_seq`,
    [lane, receiver, maxAttempts],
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
