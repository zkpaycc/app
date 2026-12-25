import { WebhookAttemptEntity } from '@app/db';
import type { DataSource, EntityManager } from 'typeorm';
import type { TakenDelivery } from './delivery-store.js';
import { recordFailure, recordPingFailure, recordPingSuccess, recordSuccess } from './endpoint-health.js';

export interface Attempt {
  readonly statusCode: number | null;
  readonly error: string | null;
  readonly durationMs: number;
  readonly signerAddress: string | null;
}

/** Locks the endpoint before the delivery, as deleting an endpoint does. */
export async function recordAttempt(
  dataSource: DataSource,
  delivery: TakenDelivery,
  attempt: Attempt,
): Promise<void> {
  await dataSource.transaction(async (manager) => {
    await recordHealth(manager, delivery, attempt.error === null);
    if (attempt.error === null) await complete(manager, delivery);
    else await keepOrGiveUp(manager, delivery);
    await insertAttempt(manager, delivery, attempt);
  });
}

/** Says nothing about the endpoint, as nobody could be sent this event. */
export async function recordUnsendable(
  dataSource: DataSource,
  delivery: TakenDelivery,
  error: string,
): Promise<void> {
  const attempt = { statusCode: null, error, durationMs: 0, signerAddress: null };
  await dataSource.transaction(async (manager) => {
    await keepOrGiveUp(manager, { ...delivery, isLast: true });
    await insertAttempt(manager, delivery, attempt);
  });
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

/** Also when the delivery was closed or tried again since, as the receiver has the event. */
async function complete(
  manager: EntityManager,
  { eventSeq, endpointId, attempt }: TakenDelivery,
): Promise<void> {
  await manager.query(
    `UPDATE webhook_deliveries SET status = 'delivered', next_attempt_at = NULL
     WHERE event_seq = $1 AND endpoint_id = $2 AND attempts_before_resend < $3`,
    [eventSeq, endpointId, attempt],
  );
}

async function insertAttempt(
  manager: EntityManager,
  { eventSeq, endpointId, attempt: number }: TakenDelivery,
  attempt: Attempt,
): Promise<void> {
  await manager.insert(WebhookAttemptEntity, {
    eventSeq,
    endpointId,
    attempt: number,
    ...attempt,
  });
}

async function keepOrGiveUp(
  manager: EntityManager,
  { eventSeq, endpointId, attempt, isLast }: TakenDelivery,
): Promise<void> {
  await manager.query(
    `UPDATE webhook_deliveries
     SET status = CASE WHEN $4 THEN 'failed' ELSE 'retrying' END,
         next_attempt_at = CASE WHEN $4 THEN NULL ELSE next_attempt_at END
     WHERE event_seq = $1 AND endpoint_id = $2 AND attempts = $3 AND next_attempt_at IS NOT NULL`,
    [eventSeq, endpointId, attempt, isLast],
  );
}
