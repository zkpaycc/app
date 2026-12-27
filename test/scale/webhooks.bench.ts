import {
  PaymentEntity,
  WebhookEndpointEntity,
  createAppDataSource,
  createOwnerScope,
  listOwnerEvents,
  type EventFilter,
} from '@app/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listDueReceivers, takeDelivery } from '../../apps/relay/src/core/delivery-store.js';
import { handOutEvents } from '../../apps/relay/src/core/hand-out.js';
import { DATABASE_URL } from '../stores.js';
import { BIGGEST_MERCHANT, DONATIONS } from './history.js';
import { times } from './traffic.js';

describe('webhooks after a year of payments', () => {
  const dataSource = createAppDataSource(DATABASE_URL);
  const owner = { merchantId: BIGGEST_MERCHANT, role: 'owner', via: 'session' } as const;
  let endpointId: string;
  let paymentDigest: Buffer;

  beforeAll(async () => {
    await dataSource.initialize();
    const { manager } = dataSource;
    ({ id: endpointId } = await manager.findOneByOrFail(WebhookEndpointEntity, {
      merchantId: BIGGEST_MERCHANT,
    }));
    ({ digest: paymentDigest } = await manager.findOneByOrFail(PaymentEntity, {
      referenceId: DONATIONS,
    }));
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  it.for<{ name: string; filter?: () => EventFilter; testMode?: boolean }>([
    { name: 'all events' },
    { name: 'a type that never happened', filter: () => ({ type: 'payment.deferred' }) },
    { name: 'what an endpoint got', filter: () => ({ endpointId }) },
    {
      name: 'a type that an endpoint never got',
      filter: () => ({ endpointId, type: 'payment.deferred' }),
    },
    { name: 'what happened to an address for donations', filter: () => ({ paymentDigest }) },
    {
      name: 'a type that never happened there',
      filter: () => ({ paymentDigest, type: 'payment.deferred' }),
    },
    { name: 'the events of a test key that has none', testMode: true },
  ])('lists $name', async ({ name, filter, testMode = null }, { bench }) => {
    const scope = createOwnerScope({ ...owner, testMode });
    const { latency } = await bench(name, () =>
      listOwnerEvents(dataSource.manager, scope, filter?.() ?? {}, { limit: 50 }),
    ).run(times(50));

    expect(latency.p75).toBeLessThan(50);
  });

  describe('with 50,000 events to send', () => {
    beforeAll(async () => {
      await dataSource.query(
        `INSERT INTO events (id, type, digest, merchant_id, livemode, data, dedupe_key)
         SELECT 'evt_waiting_' || seq, type, digest, merchant_id, livemode, data, 'waiting:' || seq
         FROM events WHERE type <> 'payment.state_changed' ORDER BY seq LIMIT 50000`,
      );
    });

    afterAll(async () => {
      await dataSource.query(
        `WITH waiting AS (DELETE FROM webhook_deliveries d USING events e
                          WHERE e.seq = d.event_seq AND e.dedupe_key LIKE 'waiting:%')
         DELETE FROM events WHERE dedupe_key LIKE 'waiting:%'`,
      );
    });

    it('hands them out', async ({ bench }) => {
      const { latency } = await bench('hand out 500', () => handOutEvents(dataSource, 500)).run(
        times(50),
      );

      expect(latency.p75).toBeLessThan(500);
    });

    it('finds who gets one next', async ({ bench }) => {
      const list = await bench('list the receivers', () =>
        listDueReceivers(dataSource.manager, 300),
      ).run(times(50));
      const take = await bench('take a delivery', () =>
        takeDelivery(dataSource.manager, 'answering', endpointId),
      ).run(times(50));

      expect(list.latency.p75).toBeLessThan(100);
      expect(take.latency.p75).toBeLessThan(20);
    });
  });
});
