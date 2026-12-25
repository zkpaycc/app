import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openEmptyDatabase } from '../../../test/payments.js';
import {
  insertDelivery,
  insertEndpoint,
  insertEvent,
  readDelivery,
} from '../../../test/webhooks.js';
import {
  closeDeliveries,
  openDeliveries,
  receiverOf,
  type DeliveryKey,
  type WebhookDeliveryEntity,
  type WebhookEndpointEntity,
} from './index.js';

const HOUR_MS = 3_600_000;

describe('webhook deliveries', () => {
  let dataSource: DataSource;
  let endpoint: WebhookEndpointEntity;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    endpoint = await insertEndpoint(dataSource);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const insert = async (
    change?: Partial<WebhookDeliveryEntity>,
    to = endpoint,
  ): Promise<DeliveryKey> => {
    const event = await insertEvent(dataSource, { merchantId: to.merchantId });
    return insertDelivery(dataSource, event, to, change);
  };

  const open = (key: DeliveryKey): Promise<readonly DeliveryKey[]> =>
    openDeliveries(dataSource.manager, [{ ...key, receiver: receiverOf(endpoint) }]);

  it('are due at once, and give up after three days', async () => {
    const { merchantId } = endpoint;
    const { seq, type } = await insertEvent(dataSource, { merchantId, livemode: false });
    const key = { eventSeq: seq, endpointId: endpoint.id };

    expect(await open(key)).toEqual([key]);

    const delivery = await readDelivery(dataSource, key);

    expect(delivery).toMatchObject({
      type,
      livemode: false,
      receiver: endpoint.id,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: delivery?.createdAt,
    });
    expect(Number(delivery?.givesUpAt) - Number(delivery?.createdAt)).toBe(72 * HOUR_MS);
  });

  it('start over when they are opened again, and keep counting their attempts', async () => {
    const key = await insert({
      status: 'failed',
      attempts: 21,
      nextAttemptAt: null,
      givesUpAt: new Date(0),
    });

    expect(await open(key)).toEqual([key]);

    const delivery = await readDelivery(dataSource, key);
    expect(delivery).toMatchObject({ status: 'pending', attempts: 21, attemptsBeforeResend: 21 });
    expect(Number(delivery?.givesUpAt) - Number(delivery?.nextAttemptAt)).toBe(72 * HOUR_MS);
  });

  it('are left alone while they are still open', async () => {
    const nextAttemptAt = new Date(Date.now() + HOUR_MS);
    const key = await insert({ status: 'retrying', attempts: 3, nextAttemptAt });

    expect(await open(key)).toEqual([]);
    expect(await readDelivery(dataSource, key)).toMatchObject({
      status: 'retrying',
      attemptsBeforeResend: 0,
      nextAttemptAt,
    });
  });

  it('fail when nobody takes them any more', async () => {
    const waiting = await insert();
    const delivered = await insert({ status: 'delivered', attempts: 1, nextAttemptAt: null });
    const elsewhere = await insert({}, await insertEndpoint(dataSource));

    await closeDeliveries(dataSource.manager, [endpoint.id]);

    expect(await readDelivery(dataSource, waiting)).toMatchObject({
      status: 'failed',
      nextAttemptAt: null,
    });
    expect((await readDelivery(dataSource, delivered))?.status).toBe('delivered');
    expect((await readDelivery(dataSource, elsewhere))?.status).toBe('pending');
  });
});

describe('receiverOf', () => {
  it.each([
    ['https://hooks.example.com/a?b', 'hooks.example.com'],
    ['https://HOOKS.example.com./c', 'hooks.example.com'],
    ['https:hooks.example.com:443', 'hooks.example.com'],
    ['http://127.0.0.1:4321/x', '127.0.0.1:4321'],
  ])('is the host of the URL %s that came with a payment', (url, host) => {
    expect(receiverOf({ id: 'an-id', merchantId: null, url })).toBe(host);
  });

  it.each([
    ['a merchant registered it', 'a-merchant', 'https://hooks.example.com/a'],
    ['its URL has no host', null, 'hooks.example.com'],
  ])('is the endpoint itself when %s', (_case, merchantId, url) => {
    expect(receiverOf({ id: 'an-id', merchantId, url })).toBe('an-id');
  });
});
