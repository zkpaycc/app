import { generateEventId } from '@app/domain';
import type { EntityManager } from 'typeorm';
import { WebhookDeliveryEntity, type WebhookEndpointEntity } from './entities/index.js';

export const EVENTS_CHANNEL = 'zkpay_events';

/** Enough for two rounds of retries, as an event can be sent again any number of times. */
export const LOGGED_ATTEMPTS = 50;

export interface DeliveryKey {
  readonly eventSeq: string;
  readonly endpointId: string;
}

export interface NewDelivery extends DeliveryKey {
  readonly receiver: string;
  readonly pingUrl?: string;
}

export interface Ping extends DeliveryKey {
  readonly eventId: string;
}

/** Many payments can name the same server, while a merchant's endpoint stands for itself. */
export function receiverOf({
  id,
  merchantId,
  url,
}: Pick<WebhookEndpointEntity, 'id' | 'merchantId' | 'url'>): string {
  const host = merchantId === null ? URL.parse(url)?.host : undefined;
  return host?.replace(/\.(?=:|$)/, '') ?? id;
}

/** Of its own, so that no ping waits for the events that are due before it. */
export function pingReceiverOf(endpointId: string): string {
  return `ping:${endpointId}`;
}

export async function wakeRelay(manager: EntityManager): Promise<void> {
  await manager.query(`NOTIFY ${EVENTS_CHANNEL}`);
}

/** One that is finished starts over. One that is still open stays as it is, and is not returned. */
export async function openDeliveries(
  manager: EntityManager,
  deliveries: readonly NewDelivery[],
): Promise<DeliveryKey[]> {
  if (deliveries.length === 0) return [];
  return manager.query<DeliveryKey[]>(
    `INSERT INTO webhook_deliveries
       (event_seq, endpoint_id, type, livemode, receiver, ping_url, gives_up_at)
     SELECT e.seq, "endpointId", e.type, e.livemode, receiver, "pingUrl",
            now() + interval '72 hours'
     FROM jsonb_to_recordset($1::jsonb)
            AS opened ("eventSeq" bigint, "endpointId" uuid, receiver text, "pingUrl" text)
     JOIN events e ON e.seq = "eventSeq"
     ORDER BY e.seq, "endpointId"
     ON CONFLICT (event_seq, endpoint_id) DO UPDATE
       SET status = 'pending', next_attempt_at = now(), gives_up_at = excluded.gives_up_at,
           attempts_before_resend = webhook_deliveries.attempts
       WHERE webhook_deliveries.next_attempt_at IS NULL
     RETURNING event_seq AS "eventSeq", endpoint_id AS "endpointId"`,
    [JSON.stringify(deliveries)],
  );
}

export async function readDeliveryStatus(
  manager: EntityManager,
  { eventSeq, endpointId }: DeliveryKey,
): Promise<WebhookDeliveryEntity['status']> {
  const key = { eventSeq, endpointId };
  const { status } = await manager.findOneByOrFail(WebhookDeliveryEntity, key);
  return status;
}

export async function openPing(
  manager: EntityManager,
  { id: endpointId, merchantId }: Pick<WebhookEndpointEntity, 'id' | 'merchantId'>,
  pingUrl: string,
): Promise<Ping> {
  const eventId = generateEventId();
  const [event] = await manager.query<{ seq: string }[]>(
    `INSERT INTO events (id, type, merchant_id, livemode, data, dedupe_key, fanned_out_at)
     VALUES ($1, 'webhook.ping', $2, true, $3, $1, now()) RETURNING seq`,
    [eventId, merchantId, { merchant_id: merchantId, endpoint_id: endpointId }],
  );
  const key = { eventSeq: event?.seq ?? '', endpointId };
  await openDeliveries(manager, [{ ...key, receiver: pingReceiverOf(endpointId), pingUrl }]);
  await wakeRelay(manager);
  return { eventId, ...key };
}

/** Belongs in the transaction after which the receiver takes nothing more. */
export async function closeDeliveries(
  manager: EntityManager,
  receivers: readonly string[],
): Promise<void> {
  await manager.query(
    `UPDATE webhook_deliveries SET status = 'failed', next_attempt_at = NULL
     WHERE receiver = ANY($1) AND next_attempt_at IS NOT NULL`,
    [receivers],
  );
}
