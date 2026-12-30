import {
  closeDeliveries,
  openDeliveries,
  openPing,
  receiverOf,
  type DeliveryKey,
  type WebhookDeliveryEntity,
  type WebhookEndpointEntity,
} from '@app/db';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertPayment } from '../../../../test/payments.js';
import { openEmptyDatabase } from '../../../../test/stores.js';
import {
  insertDelivery,
  insertEndpoint,
  insertEvent,
  readDelivery,
} from '../../../../test/webhooks.js';
import { giveBackDelivery, listDueReceivers, takeDelivery } from './delivery-store.js';

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

describe('the deliveries that are due', () => {
  let dataSource: DataSource;
  let endpoint: WebhookEndpointEntity;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE webhook_deliveries CASCADE');
    endpoint = await insertEndpoint(dataSource);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const insert = async (
    change: Partial<WebhookDeliveryEntity> = {},
    to = endpoint,
  ): Promise<DeliveryKey> => {
    const event = await insertEvent(dataSource, { merchantId: to.merchantId });
    return insertDelivery(dataSource, event, to, change);
  };

  const take = (receiver = endpoint.id) =>
    takeDelivery(dataSource.manager, 'answering', receiver);

  const waitOf = async (key: DeliveryKey): Promise<number> => {
    const delivery = await readDelivery(dataSource, key);
    return Number(delivery?.nextAttemptAt) - Date.now();
  };

  describe('takeDelivery', () => {
    it('takes the one that has waited longest', async () => {
      await insert();
      const oldest = await insert({ nextAttemptAt: new Date(Date.now() - HOUR_MS) });

      expect(await take()).toMatchObject({ ...oldest, attempt: 1, url: endpoint.url });
    });

    it('leaves alone what is not due yet or not for this receiver', async () => {
      await insert({ nextAttemptAt: new Date(Date.now() + SECOND_MS) });
      await insert({}, await insertEndpoint(dataSource));

      expect(await take()).toBeNull();
    });

    it('gives each delivery to one of those who ask at the same time', async () => {
      const keys = [await insert(), await insert(), await insert()];

      const taken = await Promise.all(Array.from({ length: 8 }, () => take()));

      const seqs = taken.flatMap((delivery) => delivery?.eventSeq ?? []);
      expect(seqs.toSorted()).toEqual(keys.map(({ eventSeq }) => eventSeq).toSorted());
    });

    it('does not wait for the one that another relay is taking', async () => {
      const oldest = await insert({ nextAttemptAt: new Date(Date.now() - HOUR_MS) });
      const newer = await insert();

      const taken = await dataSource.transaction(async (other) => [
        await takeDelivery(other, 'answering', endpoint.id),
        await take(),
      ]);

      expect(taken).toMatchObject([oldest, newer]);
    });

    it('sets the next attempt at once, after the first 10s backoff window', async () => {
      const key = await insert();

      await take();

      expect(await waitOf(key)).toBeGreaterThan(7 * SECOND_MS);
      expect(await take()).toBeNull();
    });

    it.each([
      [0, 10 * SECOND_MS],
      [1, 30 * SECOND_MS],
      [2, 2 * MINUTE_MS],
      [3, 5 * MINUTE_MS],
      [4, 30 * MINUTE_MS],
      [18, 30 * MINUTE_MS],
    ])('follows 10s -> 30s -> 2m -> 5m -> 30m backoff after %i attempts', async (attempts, waitMs) => {
      const key = await insert({ attempts });

      await take();

      const actualMs = await waitOf(key);
      expect(actualMs).toBeGreaterThan(0.75 * waitMs);
      expect(actualMs).toBeLessThan(1.25 * waitMs);
    });

    it('spreads what failed together', async () => {
      const keys = await Promise.all(Array.from({ length: 5 }, () => insert({ attempts: 5 })));
      for (const _ of keys) await take();

      const waits = await Promise.all(keys.map(waitOf));

      expect(Math.max(...waits) - Math.min(...waits)).toBeGreaterThan(10 * SECOND_MS);
    });

    it('starts over with short waits when it is sent again', async () => {
      const key = await insert({ attempts: 20, status: 'failed', nextAttemptAt: null });
      await openDeliveries(dataSource.manager, [{ ...key, receiver: endpoint.id }]);

      expect(await take()).toMatchObject({ attempt: 21, isLast: false });
      expect(await waitOf(key)).toBeLessThan(15 * SECOND_MS);
    });

    it.each([
      [18, false],
      [19, true],
    ])('marks attempt after %i prior attempts as isLast=%s (max 20 attempts)', async (attempts, isLast) => {
      await insert({ attempts });

      expect(await take()).toMatchObject({ isLast });
    });

    it('gives a failing endpoint one try per event', async () => {
      const degraded = await insertEndpoint(dataSource, {
        status: 'failing',
        failingSince: new Date(),
      });
      await insert({ attempts: 0 }, degraded);

      expect(await takeDelivery(dataSource.manager, 'failing', degraded.id)).toMatchObject({
        attempt: 1,
        isLast: true,
      });
    });

    it('brings the event as it is stored', async () => {
      const event = await insertEvent(dataSource, { merchantId: endpoint.merchantId });
      await insertDelivery(dataSource, event, endpoint);

      expect((await take())?.event).toEqual({
        id: event.id,
        type: event.type,
        createdAt: event.createdAt,
        data: event.data,
      });
    });

    it('takes a ping to its own URL, and just once', async () => {
      await openPing(dataSource.manager, endpoint, 'https://new.example.com/');

      const ping = await takeDelivery(dataSource.manager, 'pings', `ping:${endpoint.id}`);

      expect(ping).toMatchObject({
        url: 'https://new.example.com/',
        isLast: true,
        event: { type: 'webhook.ping' },
      });
    });
  });

  describe('giveBackDelivery', () => {
    it('undoes an attempt that never reached the receiver', async () => {
      const key = await insert({ status: 'retrying', attempts: 3 });
      const taken = await take();
      if (taken === null) throw new Error('nothing was due');

      await giveBackDelivery(dataSource.manager, taken);

      expect(await readDelivery(dataSource, key)).toMatchObject({ status: 'retrying', attempts: 3 });
      expect(await take()).toMatchObject({ ...key, attempt: 4 });
    });

    it('does not open what was closed in the meantime', async () => {
      const key = await insert();
      const taken = await take();
      if (taken === null) throw new Error('nothing was due');
      await closeDeliveries(dataSource.manager, [endpoint.id]);

      await giveBackDelivery(dataSource.manager, taken);

      expect(await readDelivery(dataSource, key)).toMatchObject({
        status: 'failed',
        nextAttemptAt: null,
      });
    });

    it('does not touch a delivery that was sent again since', async () => {
      const key = await insert();
      const taken = await take();
      if (taken === null) throw new Error('nothing was due');
      await closeDeliveries(dataSource.manager, [endpoint.id]);
      await openDeliveries(dataSource.manager, [{ ...key, receiver: endpoint.id }]);

      await giveBackDelivery(dataSource.manager, taken);

      expect(await take()).toMatchObject({ ...key, attempt: 2 });
    });

    it('does not touch an attempt that came after it', async () => {
      const key = await insert();
      const taken = await take();
      if (taken === null) throw new Error('nothing was due');
      await dataSource.query('UPDATE webhook_deliveries SET next_attempt_at = now()');
      await take();

      await giveBackDelivery(dataSource.manager, taken);

      expect(await readDelivery(dataSource, key)).toMatchObject({ attempts: 2 });
      expect(await waitOf(key)).toBeGreaterThan(SECOND_MS);
    });
  });

  describe('listDueReceivers', () => {
    const list = (perLane = 10) => listDueReceivers(dataSource.manager, perLane);

    it('counts what is due for each receiver', async () => {
      await insert();
      await insert();
      await insert({ nextAttemptAt: new Date(Date.now() + SECOND_MS) });

      expect(await list()).toEqual([{ lane: 'answering', receiver: endpoint.id, due: 2 }]);
    });

    it('has a lane for pings, for failing endpoints and for the URLs of payments', async () => {
      const failing = await insertEndpoint(dataSource, { failingSince: new Date() });
      await insert({}, failing);
      const { digest } = await insertPayment(dataSource);
      const inline = await insertEndpoint(dataSource, { merchantId: null, paymentDigest: digest });
      await insert({}, inline);
      const ping = await openPing(dataSource.manager, failing, failing.url);

      const due = await list();

      expect(due.toSorted((a, b) => a.lane.localeCompare(b.lane))).toEqual([
        { lane: 'failing', receiver: failing.id, due: 1 },
        { lane: 'inline', receiver: receiverOf(inline), due: 1 },
        { lane: 'pings', receiver: `ping:${ping.endpointId}`, due: 1 },
      ]);
    });

    it('takes only so many receivers of each lane, those that have waited longest first', async () => {
      const longest = await insertEndpoint(dataSource);
      await insert({ nextAttemptAt: new Date(Date.now() - HOUR_MS) }, longest);
      await insert();
      const failing = await insertEndpoint(dataSource, { failingSince: new Date() });
      await insert({}, failing);

      expect((await list(1)).map(({ receiver }) => receiver).toSorted()).toEqual(
        [longest.id, failing.id].toSorted(),
      );
    });

    it('does not let those with a long backlog keep out the others', async () => {
      await insert({ nextAttemptAt: new Date(Date.now() - HOUR_MS) });
      await insert({ nextAttemptAt: new Date(Date.now() - HOUR_MS) });
      const other = await insertEndpoint(dataSource);
      await insert({}, other);

      expect(await list(1)).toEqual([{ lane: 'answering', receiver: other.id, due: 1 }]);
    });

    it('moves a failing inline URL out of the inline lane into the failing lane', async () => {
      const { digest } = await insertPayment(dataSource);
      const failingInline = await insertEndpoint(dataSource, {
        merchantId: null,
        paymentDigest: digest,
        failingSince: new Date(),
      });
      await insert({}, failingInline);

      expect(await list()).toEqual([
        { lane: 'failing', receiver: receiverOf(failingInline), due: 1 },
      ]);
    });

    it('rotates failing receivers by tried_at so a busy endpoint does not starve others', async () => {
      const first = await insertEndpoint(dataSource, {
        status: 'failing',
        failingSince: new Date(Date.now() - HOUR_MS),
      });
      const second = await insertEndpoint(dataSource, {
        status: 'failing',
        failingSince: new Date(Date.now() - HOUR_MS),
      });
      await insert({ nextAttemptAt: new Date(Date.now() - 2 * MINUTE_MS) }, first);
      await insert({ nextAttemptAt: new Date(Date.now() - MINUTE_MS) }, second);
      await insert({ nextAttemptAt: new Date(Date.now() - MINUTE_MS) }, second);

      const [pickedFirst] = await listDueReceivers(dataSource.manager, 1);
      expect(pickedFirst?.receiver).toBe(first.id);
      await takeDelivery(dataSource.manager, 'failing', first.id);
      await insert({ nextAttemptAt: new Date(Date.now() - 3 * MINUTE_MS) }, first);

      const [pickedSecond] = await listDueReceivers(dataSource.manager, 1);
      expect(pickedSecond?.receiver).toBe(second.id);
    });

    it('agrees with those who take the deliveries', async () => {
      await insert({}, await insertEndpoint(dataSource, { failingSince: new Date() }));
      const [due] = await list();
      if (due === undefined) throw new Error('nothing was due');

      expect(await takeDelivery(dataSource.manager, 'answering', due.receiver)).toBeNull();
      expect(await takeDelivery(dataSource.manager, due.lane, due.receiver)).not.toBeNull();
    });
  });
});
