import { LOGGED_ATTEMPTS, type DeliveryAttempt, type WebhookDeliveryEntity } from '@app/db';
import type { DataSource, EntityManager } from 'typeorm';
import type { TakenDelivery } from './delivery-store.js';
import { recordFailure, recordPingFailure, recordPingSuccess, recordSuccess } from './endpoint-health.js';

export type Attempt = Omit<DeliveryAttempt, 'attempt' | 'at'>;

interface Outcome {
  readonly status: WebhookDeliveryEntity['status'];
  /** SQL for whether the attempt still decides, as the delivery can have moved on since it began. */
  readonly stillCounts: string;
}

/** Locks the endpoint before the delivery, as deleting an endpoint does. */
export async function recordAttempt(
  dataSource: DataSource,
  delivery: TakenDelivery,
  attempt: Attempt,
): Promise<void> {
  await dataSource.transaction(async (manager) => {
    await recordHealth(manager, delivery, attempt.error === null);
    await moveOn(manager, delivery, attempt);
  });
}

/** Says nothing about the endpoint, as nobody could be sent this event. */
export async function recordUnsendable(
  { manager }: DataSource,
  delivery: TakenDelivery,
  error: string,
): Promise<void> {
  const attempt = { statusCode: null, error, durationMs: 0, signerAddress: null };
  await moveOn(manager, { ...delivery, isLast: true }, attempt);
}

async function recordHealth(
  manager: EntityManager,
  { endpointId, isPing, isLast, url }: TakenDelivery,
  isDelivered: boolean,
): Promise<void> {
  if (isPing && isDelivered) await recordPingSuccess(manager, endpointId, url);
  else if (isPing) await recordPingFailure(manager, endpointId, url);
  else if (isDelivered) await recordSuccess(manager, endpointId);
  else await recordFailure(manager, endpointId, isLast);
}

async function moveOn(
  manager: EntityManager,
  delivery: TakenDelivery,
  attempt: Attempt,
): Promise<void> {
  const { eventSeq, endpointId, attempt: number } = delivery;
  const { status, stillCounts } = outcomeOf(delivery, attempt);
  const ended: DeliveryAttempt = { attempt: number, at: new Date().toISOString(), ...attempt };
  await manager.query(
    `UPDATE webhook_deliveries
     SET status = CASE WHEN ${stillCounts} THEN $4 ELSE status END,
         next_attempt_at = CASE WHEN ${stillCounts} AND $4 <> 'retrying' THEN NULL
                                ELSE next_attempt_at END,
         attempt_log = jsonb_path_query_array(
           attempt_log || $5::jsonb, '$[last - ${String(LOGGED_ATTEMPTS - 1)} to last]')
     WHERE event_seq = $1 AND endpoint_id = $2`,
    [eventSeq, endpointId, number, status, JSON.stringify(ended)],
  );
}

function outcomeOf({ isLast }: TakenDelivery, { error }: Attempt): Outcome {
  if (error === null) {
    // The receiver has the event, even when the delivery was closed or tried again since.
    return { status: 'delivered', stillCounts: 'attempts_before_resend < $3' };
  }
  return {
    status: isLast ? 'failed' : 'retrying',
    stillCounts: 'attempts = $3 AND next_attempt_at IS NOT NULL',
  };
}
