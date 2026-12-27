import { LOGGED_ATTEMPTS, WebhookDeliveryEntity, type DeliveryAttempt } from '@app/db';
import type { DataSource, EntityManager } from 'typeorm';
import type { TakenDelivery } from './delivery-store.js';
import {
  recordFailure,
  recordPingFailure,
  recordPingSuccess,
  recordSuccess,
} from './endpoint-health.js';

export type Attempt = Omit<DeliveryAttempt, 'attempt' | 'at'>;

/** Changes the endpoint first, as deleting one does. The other way round the two could deadlock. */
export async function recordAttempt(
  dataSource: DataSource,
  delivery: TakenDelivery,
  attempt: Attempt,
): Promise<void> {
  await dataSource.transaction(async (manager) => {
    await recordHealth(manager, delivery, attempt.error === null);
    await recordOutcome(manager, delivery, attempt);
  });
}

/** Permanently fails an unsendable delivery without blaming endpoint health (e.g. body too large or invalid on-chain tx). */
export async function recordUnsendable(
  dataSource: DataSource,
  delivery: TakenDelivery,
  error: string,
  durationMs = 0,
): Promise<void> {
  const attempt = { statusCode: null, error, durationMs, signerAddress: null };
  await dataSource.transaction((manager) =>
    recordOutcome(manager, { ...delivery, isLast: true }, attempt),
  );
}

/**
 * Defers a delivery for retry when on-chain verification is temporarily unavailable (e.g. RPC lag
 * or outage) without blaming the merchant's endpoint health. Gives up cleanly if `isLast`.
 */
export async function recordVerificationDeferred(
  dataSource: DataSource,
  delivery: TakenDelivery,
  error: string,
  durationMs: number,
): Promise<void> {
  const attempt = { statusCode: null, error, durationMs, signerAddress: null };
  await dataSource.transaction((manager) => recordOutcome(manager, delivery, attempt));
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

async function recordOutcome(
  manager: EntityManager,
  { eventSeq, endpointId, attempt: number, isLast }: TakenDelivery,
  attempt: Attempt,
): Promise<void> {
  const key = { eventSeq, endpointId };
  const delivery = await manager.findOneOrFail(WebhookDeliveryEntity, {
    where: key,
    lock: { mode: 'pessimistic_write' },
  });
  const ended: DeliveryAttempt = { attempt: number, at: new Date().toISOString(), ...attempt };
  await manager.update(WebhookDeliveryEntity, key, {
    ...outcomeOf(ended, isLast, delivery),
    attemptLog: withAttempt(delivery.attemptLog, ended),
  });
}

/** The delivery can have moved on while the attempt was under way. */
function outcomeOf(
  { attempt, error }: DeliveryAttempt,
  isLast: boolean,
  { attempts, attemptsBeforeResend, nextAttemptAt }: WebhookDeliveryEntity,
): Partial<Pick<WebhookDeliveryEntity, 'status' | 'nextAttemptAt'>> {
  const wasSentAgain = attempt <= attemptsBeforeResend;
  if (wasSentAgain) return {};
  // The receiver has the event, even when the delivery was closed or tried again since.
  if (error === null) return { status: 'delivered', nextAttemptAt: null };
  const isOver = attempt < attempts || nextAttemptAt === null;
  if (isOver) return {};
  return isLast ? { status: 'failed', nextAttemptAt: null } : { status: 'retrying' };
}

function withAttempt(log: readonly DeliveryAttempt[], ended: DeliveryAttempt): DeliveryAttempt[] {
  return [...log, ended].toSorted((a, b) => a.attempt - b.attempt).slice(-LOGGED_ATTEMPTS);
}
