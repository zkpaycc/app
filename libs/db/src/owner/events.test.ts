import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertPayment } from '../../../../test/payments.js';
import { openEmptyDatabase } from '../../../../test/stores.js';
import {
  countWakeUps,
  insertAttempt,
  insertDelivery,
  insertEndpoint,
  insertEvent,
  insertMerchant,
  readDelivery,
} from '../../../../test/webhooks.js';
import {
  receiverOf,
  type EventEntity,
  type WebhookDeliveryEntity,
  type WebhookEndpointEntity,
} from '../index.js';
import {
  createOwnerScope,
  getOwnerEvent,
  listOwnerAttempts,
  listOwnerEvents,
  listResendTargets,
  resendOwnerEvent,
  type EventFilter,
  type OwnerEvent,
  type OwnerScope,
} from './index.js';

describe('events of a merchant', () => {
  let dataSource: DataSource;
  let scope: OwnerScope;
  let merchantId: string;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    merchantId = await insertMerchant(dataSource);
    scope = createOwnerScope({ merchantId, role: 'owner', via: 'session' });
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const addEndpoint = (change: Partial<WebhookEndpointEntity> = {}) =>
    insertEndpoint(dataSource, { merchantId, ...change });

  const list = async (filter: EventFilter = {}, by = scope): Promise<readonly OwnerEvent[]> => {
    const { rows } = await listOwnerEvents(dataSource.manager, by, filter, { limit: 10 });
    return rows;
  };

  const listIds = async (filter?: EventFilter, by?: OwnerScope): Promise<string[]> =>
    (await list(filter, by)).map(({ event }) => event.id);

  it('come newest first, with how each delivery stands', async () => {
    const [endpoint, other] = [await addEndpoint(), await addEndpoint()];
    const older = await insertEvent(dataSource, { merchantId });
    const newer = await insertEvent(dataSource, { merchantId });
    const delivery = await insertDelivery(dataSource, older, endpoint, {
      status: 'delivered',
      attempts: 2,
      nextAttemptAt: null,
    });
    await insertAttempt(dataSource, delivery, { attempt: 1, error: 'timeout' });
    await insertAttempt(dataSource, delivery, { attempt: 2, statusCode: 204 });
    await insertDelivery(dataSource, older, other);

    const listed = await list();

    expect(listed.map(({ event }) => event.id)).toEqual([newer.id, older.id]);
    expect(listed[0]?.deliveries).toEqual([]);
    expect(listed[1]?.deliveries).toEqual([
      expect.objectContaining({
        endpointId: endpoint.id,
        status: 'delivered',
        attempts: 2,
        lastStatusCode: 204,
        lastError: null,
      }),
      expect.objectContaining({
        endpointId: other.id,
        status: 'pending',
        attempts: 0,
        lastStatusCode: null,
        lastError: null,
      }),
    ]);
  });

  it('show the last answer while the next attempt is under way', async () => {
    const endpoint = await addEndpoint();
    const event = await insertEvent(dataSource, { merchantId });
    const delivery = await insertDelivery(dataSource, event, endpoint, {
      status: 'retrying',
      attempts: 2,
    });
    await insertAttempt(dataSource, delivery, { statusCode: 500, error: 'http_500' });

    const [listed] = await list();

    expect(listed?.deliveries).toMatchObject([{ attempts: 2, lastStatusCode: 500 }]);
  });

  it('name their payment', async () => {
    const { digest, idBytes } = await insertPayment(dataSource, { merchantId });
    await insertEvent(dataSource, { merchantId, digest });

    const [listed] = await list();

    expect(listed?.paymentIdBytes).toEqual(idBytes);
  });

  it.each(['merchant', 'endpoint', 'payment'])('come in pages, those of one %s', async (of) => {
    const endpoint = await addEndpoint();
    const { digest } = await insertPayment(dataSource, { merchantId });
    const ids: string[] = [];
    for (const type of ['payment.seen', 'payment.seen', 'payment.confirmed', 'payment.seen']) {
      const event = await insertEvent(dataSource, { merchantId, digest, type });
      await insertDelivery(dataSource, event, endpoint);
      ids.unshift(event.id);
    }
    const filter: EventFilter = {
      ...(of === 'endpoint' && { endpointId: endpoint.id }),
      ...(of === 'payment' && { paymentDigest: digest }),
    };

    const pages: string[][] = [];
    let after: EventEntity | null | undefined;
    while (after !== null) {
      const page = await listOwnerEvents(dataSource.manager, scope, filter, { limit: 1, after });
      pages.push(page.rows.map(({ event }) => event.id));
      after = page.next;
    }

    expect(pages).toEqual(ids.map((id) => [id]));
  });

  it('can be those of one endpoint, one payment or one type', async () => {
    const endpoint = await addEndpoint();
    const { digest } = await insertPayment(dataSource, { merchantId });
    const sent = await insertEvent(dataSource, { merchantId });
    const seen = await insertEvent(dataSource, { merchantId, digest, type: 'payment.seen' });
    const paid = await insertEvent(dataSource, { merchantId, digest, type: 'payment.confirmed' });
    await insertDelivery(dataSource, sent, endpoint);
    await insertDelivery(dataSource, paid, endpoint);

    expect(await listIds({ endpointId: endpoint.id })).toEqual([paid.id, sent.id]);
    expect(await listIds({ paymentDigest: digest })).toEqual([paid.id, seen.id]);
    expect(await listIds({ type: 'payment.seen' })).toEqual([seen.id]);
    expect(await listIds({ paymentDigest: digest, type: 'payment.seen' })).toEqual([seen.id]);
    expect(await listIds({ endpointId: endpoint.id, type: 'payment.confirmed' })).toEqual([paid.id]);
  });

  it('are none of a payment or an endpoint of another merchant', async () => {
    const other = await insertMerchant(dataSource);
    const endpoint = await addEndpoint({ merchantId: other });
    const { digest } = await insertPayment(dataSource, { merchantId: other });
    const event = await insertEvent(dataSource, { merchantId: other, digest, type: 'payment.seen' });
    await insertDelivery(dataSource, event, endpoint);

    expect(await listIds({ endpointId: endpoint.id })).toEqual([]);
    expect(await listIds({ paymentDigest: digest })).toEqual([]);
  });

  it('leave out what only open checkouts are told', async () => {
    const { digest } = await insertPayment(dataSource, { merchantId });
    const internal = await insertEvent(dataSource, {
      merchantId,
      digest,
      type: 'payment.state_changed',
    });

    expect(await listIds()).toEqual([]);
    expect(await getOwnerEvent(dataSource.manager, scope, internal.id)).toBeNull();
  });

  it('are shown to a key of their own mode only', async () => {
    const { digest } = await insertPayment(dataSource, { merchantId, livemode: false });
    const test = await insertEvent(dataSource, { merchantId, digest, livemode: false });
    const live = await insertEvent(dataSource, { merchantId });
    const endpoint = await addEndpoint();
    await insertDelivery(dataSource, test, endpoint);
    await insertDelivery(dataSource, live, endpoint);
    const keyOf = (testMode: boolean) =>
      createOwnerScope({ merchantId, role: null, via: 'api_key', testMode });

    for (const [filter, tests, lives] of [
      [{}, [test.id], [live.id]],
      [{ endpointId: endpoint.id }, [test.id], [live.id]],
      [{ paymentDigest: digest }, [test.id], []],
    ] as const) {
      expect(await listIds(filter, keyOf(true))).toEqual(tests);
      expect(await listIds(filter, keyOf(false))).toEqual(lives);
    }
    expect(await getOwnerEvent(dataSource.manager, keyOf(false), test.id)).toBeNull();
  });

  it('do not show what went to the URL that an anonymous caller gave', async () => {
    const { digest } = await insertPayment(dataSource, { merchantId });
    const event = await insertEvent(dataSource, { merchantId, digest });
    const inline = await insertEndpoint(dataSource, { merchantId: null, paymentDigest: digest });
    const delivery = await insertDelivery(dataSource, event, inline, { attempts: 1 });
    await insertAttempt(dataSource, delivery, { statusCode: 200 });

    const found = await getOwnerEvent(dataSource.manager, scope, event.id);

    expect(found?.deliveries).toEqual([]);
    expect(await listOwnerAttempts(dataSource.manager, scope, event.seq)).toEqual([]);
  });

  it('stay with their merchant', async () => {
    const event = await insertEvent(dataSource, { merchantId: await insertMerchant(dataSource) });

    expect(await listIds()).toEqual([]);
    expect(await getOwnerEvent(dataSource.manager, scope, event.id)).toBeNull();
  });

  it('list their attempts in order', async () => {
    const endpoint = await addEndpoint();
    const event = await insertEvent(dataSource, { merchantId });
    const delivery = await insertDelivery(dataSource, event, endpoint, { attempts: 2 });
    await insertAttempt(dataSource, delivery, { attempt: 2, statusCode: 204 });
    await insertAttempt(dataSource, delivery, { attempt: 1, error: 'timeout' });

    const attempts = await listOwnerAttempts(dataSource.manager, scope, event.seq);

    expect(attempts.map(({ attempt }) => attempt)).toEqual([1, 2]);
  });

  describe('that are sent again', () => {
    let event: EventEntity;

    beforeEach(async () => {
      event = await insertEvent(dataSource, { merchantId });
    });

    const listTargets = () => listResendTargets(dataSource.manager, scope, event.seq);

    it('can go to every endpoint, also to a new one', async () => {
      const endpoint = await addEndpoint();

      expect(await listTargets()).toEqual([
        { endpointId: endpoint.id, isActive: true, wasSent: false, isInProgress: false },
      ]);
    });

    it.each<[string, Partial<WebhookDeliveryEntity>, boolean]>([
      ['is over', { status: 'failed', nextAttemptAt: null }, false],
      ['is still going on', {}, true],
    ])('know whether their last delivery %s', async (_case, change, isInProgress) => {
      const endpoint = await addEndpoint();
      await insertDelivery(dataSource, event, endpoint, change);

      expect(await listTargets()).toMatchObject([{ wasSent: true, isInProgress }]);
    });

    it.each<[string, Partial<WebhookEndpointEntity>]>([
      ['disabled', { status: 'disabled' }],
      ['deleted', { status: 'disabled', deletedAt: new Date() }],
    ])('know that an endpoint they went to is %s', async (_case, change) => {
      const endpoint = await addEndpoint(change);
      await insertDelivery(dataSource, event, endpoint, {
        status: 'delivered',
        attempts: 1,
        nextAttemptAt: null,
      });

      expect(await listTargets()).toMatchObject([{ isActive: false, wasSent: true }]);
    });

    it('do not go to a deleted endpoint that never got them', async () => {
      await addEndpoint({ status: 'disabled', deletedAt: new Date() });

      expect(await listTargets()).toEqual([]);
    });

    it('wake the relay', async () => {
      const { id } = await addEndpoint();
      const resend = () => resendOwnerEvent(dataSource.manager, event.seq, [id]);

      expect(await countWakeUps(resend)).toBe(1);
    });

    it('are due at once', async () => {
      const endpoint = await addEndpoint();
      const key = { eventSeq: event.seq, endpointId: endpoint.id };

      expect(await resendOwnerEvent(dataSource.manager, event.seq, [endpoint.id])).toEqual([key]);

      const delivery = await readDelivery(dataSource, key);
      expect(delivery).toMatchObject({ receiver: receiverOf(endpoint), status: 'pending' });
      expect(Number(delivery?.nextAttemptAt)).toBeLessThanOrEqual(Date.now());
    });
  });
});
