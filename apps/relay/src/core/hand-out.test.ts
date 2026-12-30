import { WebhookDeliveryEntity, WebhookEndpointEntity, type EventEntity } from '@app/db';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sendDuring } from '../../../../test/concurrent-writers.js';
import { insertPayment } from '../../../../test/payments.js';
import { openEmptyDatabase } from '../../../../test/stores.js';
import { insertEndpoint, insertEvent, insertMerchant } from '../../../../test/webhooks.js';
import { handOutEvents } from './hand-out.js';

describe('handOutEvents', () => {
  let dataSource: DataSource;
  let merchantId: string;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE events CASCADE');
    merchantId = await insertMerchant(dataSource);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const listDeliveries = async (): Promise<string[]> => {
    const deliveries = await dataSource.manager.find(WebhookDeliveryEntity);
    return deliveries.map(({ eventSeq, endpointId }) => `${eventSeq} ${endpointId}`).toSorted();
  };

  const pairsOf = (
    events: readonly EventEntity[],
    endpoints: readonly WebhookEndpointEntity[],
  ): string[] =>
    events.flatMap(({ seq }) => endpoints.map(({ id }) => `${seq} ${id}`)).toSorted();

  it('opens a delivery of each event for each endpoint of the merchant', async () => {
    const endpoints = [
      await insertEndpoint(dataSource, { merchantId }),
      await insertEndpoint(dataSource, { merchantId, status: 'failing' }),
    ];
    const events = [
      await insertEvent(dataSource, { merchantId }),
      await insertEvent(dataSource, { merchantId }),
    ];

    expect(await handOutEvents(dataSource, 10)).toHaveLength(2);
    expect(await listDeliveries()).toEqual(pairsOf(events, endpoints));
  });

  it('hands every event out only once', async () => {
    await insertEndpoint(dataSource, { merchantId });
    await insertEvent(dataSource, { merchantId });
    await handOutEvents(dataSource, 10);

    expect(await handOutEvents(dataSource, 10)).toEqual([]);
  });

  it.each<[string, Partial<WebhookEndpointEntity>]>([
    ['did not answer a ping yet', { status: 'verifying' }],
    ['is disabled', { status: 'disabled' }],
    ['is deleted', { deletedAt: new Date() }],
    ['wants other events', { types: ['payment.confirmed'] }],
  ])('leaves out an endpoint that %s', async (_case, change) => {
    await insertEndpoint(dataSource, { merchantId, ...change });
    await insertEvent(dataSource, { merchantId });

    expect(await handOutEvents(dataSource, 10)).toHaveLength(1);
    expect(await listDeliveries()).toEqual([]);
  });

  it('includes an endpoint that asked for this type', async () => {
    const endpoint = await insertEndpoint(dataSource, {
      merchantId,
      types: ['payment.confirmed', 'destination.changed'],
    });
    const event = await insertEvent(dataSource, { merchantId });

    await handOutEvents(dataSource, 10);

    expect(await listDeliveries()).toEqual(pairsOf([event], [endpoint]));
  });

  it('includes the URL that came with the payment, limited by its host', async () => {
    const { digest } = await insertPayment(dataSource);
    const inline = await insertEndpoint(dataSource, { merchantId: null, paymentDigest: digest });
    await insertEvent(dataSource, { digest });
    await insertEvent(dataSource, { digest: (await insertPayment(dataSource)).digest });

    await handOutEvents(dataSource, 10);

    expect(await dataSource.manager.find(WebhookDeliveryEntity)).toMatchObject([
      { endpointId: inline.id, receiver: 'hooks.example.com' },
    ]);
  });

  it('sends a payment with a per-payment webhook_url only to that URL, not dashboard endpoints', async () => {
    const dashboard = await insertEndpoint(dataSource, { merchantId });
    const overriddenPayment = await insertPayment(dataSource, { merchantId });
    const normalPayment = await insertPayment(dataSource, { merchantId });
    const inline = await insertEndpoint(dataSource, {
      merchantId: null,
      paymentDigest: overriddenPayment.digest,
    });
    const overriddenEvent = await insertEvent(dataSource, {
      merchantId,
      digest: overriddenPayment.digest,
    });
    const normalEvent = await insertEvent(dataSource, {
      merchantId,
      digest: normalPayment.digest,
    });
    const accountEvent = await insertEvent(dataSource, { merchantId });

    await handOutEvents(dataSource, 10);

    expect(await listDeliveries()).toEqual(
      [
        `${overriddenEvent.seq} ${inline.id}`,
        `${normalEvent.seq} ${dashboard.id}`,
        `${accountEvent.seq} ${dashboard.id}`,
      ].toSorted(),
    );
  });

  it('sends nobody a webhook about what only open checkouts are told', async () => {
    const { digest } = await insertPayment(dataSource, { merchantId });
    await insertEndpoint(dataSource, { merchantId });
    const { seq, id } = await insertEvent(dataSource, {
      merchantId,
      digest,
      type: 'payment.state_changed',
    });

    expect(await handOutEvents(dataSource, 10)).toEqual([
      { seq, id, type: 'payment.state_changed', digest },
    ]);
    expect(await listDeliveries()).toEqual([]);
  });

  it('takes the oldest events first, up to a limit', async () => {
    const oldest = await insertEvent(dataSource, { merchantId });
    await insertEvent(dataSource, { merchantId });

    const events = await handOutEvents(dataSource, 1);

    expect(events.map(({ id }) => id)).toEqual([oldest.id]);
  });

  it('shares the events with another relay', async () => {
    const endpoint = await insertEndpoint(dataSource, { merchantId });
    const events: EventEntity[] = [];
    for (let i = 0; i < 20; i += 1) events.push(await insertEvent(dataSource, { merchantId }));

    const batches = await Promise.all(
      Array.from({ length: 4 }, () => handOutEvents(dataSource, 5)),
    );

    const ids = batches.flat().map(({ id }) => id);
    expect(ids.toSorted()).toEqual(events.map(({ id }) => id).toSorted());
    expect(await listDeliveries()).toEqual(pairsOf(events, [endpoint]));
  });

  it('does not wait for the events that another relay is handing out', async () => {
    const taken = await insertEvent(dataSource, { merchantId });
    const free = await insertEvent(dataSource, { merchantId });

    const events = await dataSource.transaction(async (other) => {
      await other.query('SELECT 1 FROM events WHERE seq = $1 FOR UPDATE', [taken.seq]);
      return handOutEvents(dataSource, 10);
    });

    expect(events.map(({ id }) => id)).toEqual([free.id]);
  });

  it('keeps an event for the next time when its deliveries cannot be stored', async () => {
    await insertEndpoint(dataSource, { merchantId });
    await insertEvent(dataSource, { merchantId });

    await dataSource.query('ALTER TABLE webhook_deliveries ADD CONSTRAINT full_disk CHECK (false)');
    await expect(handOutEvents(dataSource, 10)).rejects.toThrow('full_disk');
    await dataSource.query('ALTER TABLE webhook_deliveries DROP CONSTRAINT full_disk');

    expect(await handOutEvents(dataSource, 10)).toHaveLength(1);
    expect(await listDeliveries()).toHaveLength(1);
  });

  it('opens nothing for an endpoint that is being deleted at the same time', async () => {
    const { id } = await insertEndpoint(dataSource, { merchantId });
    await insertEvent(dataSource, { merchantId });

    const [events] = await sendDuring(
      dataSource,
      (deletion) => deletion.update(WebhookEndpointEntity, { id }, { deletedAt: new Date() }),
      [() => handOutEvents(dataSource, 10)],
    );

    expect(events).toHaveLength(1);
    expect(await listDeliveries()).toEqual([]);
  });
});
