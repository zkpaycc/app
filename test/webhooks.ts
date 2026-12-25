import {
  EVENTS_CHANNEL,
  EventEntity,
  MerchantEntity,
  WebhookAttemptEntity,
  WebhookDeliveryEntity,
  WebhookEndpointEntity,
  receiverOf,
  type DeliveryKey,
} from '@app/db';
import { generateEventId } from '@app/domain';
import { Client } from 'pg';
import type { DataSource } from 'typeorm';
import { DATABASE_URL } from './stores.js';

const DELIVERY_WINDOW_MS = 72 * 3_600_000;

/** How often the work tells the relay that there is something to send. */
export async function countWakeUps(work: () => Promise<unknown>): Promise<number> {
  const listener = new Client({ connectionString: DATABASE_URL });
  let count = 0;
  listener.on('notification', () => {
    count += 1;
  });
  await listener.connect();
  await listener.query(`LISTEN ${EVENTS_CHANNEL}`);
  await work();
  // What was announced before a query arrives before its answer.
  await listener.query('SELECT 1');
  await listener.end();
  return count;
}

export async function insertMerchant(dataSource: DataSource): Promise<string> {
  const merchants = dataSource.getRepository(MerchantEntity);
  const { id } = await merchants.save({ displayName: 'Acme Ltd', status: 'active' });
  return id;
}

/** Active, and of a merchant of its own. */
export async function insertEndpoint(
  dataSource: DataSource,
  change: Partial<WebhookEndpointEntity> = {},
): Promise<WebhookEndpointEntity> {
  const endpoints = dataSource.getRepository(WebhookEndpointEntity);
  const { id } = await endpoints.save({
    url: 'https://hooks.example.com/zkpay',
    status: 'active',
    ...change,
    merchantId: change.merchantId === undefined ? await insertMerchant(dataSource) : change.merchantId,
  });
  return endpoints.findOneByOrFail({ id });
}

/** A live `destination.changed` that nobody handed out yet. */
export async function insertEvent(
  dataSource: DataSource,
  { merchantId = null, ...change }: Partial<EventEntity>,
): Promise<EventEntity> {
  const id = generateEventId();
  const events = dataSource.getRepository(EventEntity);
  await events.insert({
    id,
    type: 'destination.changed',
    merchantId,
    livemode: true,
    dedupeKey: id,
    data: {
      merchant_id: merchantId ?? '',
      change: {
        id: '00000000-0000-4000-8000-000000000001',
        action: 'add',
        family: 'eip155',
        old: null,
        new: `eip155:8453:0x${'11'.repeat(20)}`,
        signed_by: `eip155:8453:0x${'22'.repeat(20)}`,
        applied_at: '2026-01-01T00:00:00Z',
      },
    },
    ...change,
  });
  return events.findOneByOrFail({ id: change.id ?? id });
}

/** Due now, unless it is changed. */
export async function insertDelivery(
  dataSource: DataSource,
  { seq, type, livemode }: EventEntity,
  endpoint: WebhookEndpointEntity,
  change: Partial<WebhookDeliveryEntity> = {},
): Promise<DeliveryKey> {
  const key = { eventSeq: seq, endpointId: endpoint.id };
  await dataSource.manager.insert(WebhookDeliveryEntity, {
    ...key,
    type,
    livemode,
    receiver: receiverOf(endpoint),
    givesUpAt: new Date(Date.now() + DELIVERY_WINDOW_MS),
    ...change,
  });
  return key;
}

/** The first one, which got no answer, unless it is changed. */
export async function insertAttempt(
  dataSource: DataSource,
  { eventSeq, endpointId }: DeliveryKey,
  change: Partial<WebhookAttemptEntity> = {},
): Promise<void> {
  await dataSource.manager.insert(WebhookAttemptEntity, {
    eventSeq,
    endpointId,
    attempt: 1,
    durationMs: 20,
    ...change,
  });
}

export async function readDelivery(
  dataSource: DataSource,
  { eventSeq, endpointId }: DeliveryKey,
): Promise<WebhookDeliveryEntity | null> {
  return dataSource.manager.findOneBy(WebhookDeliveryEntity, { eventSeq, endpointId });
}
