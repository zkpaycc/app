import {
  wakeRelay,
  type DeliveryKey,
  type EventEntity,
  type WebhookDeliveryEntity,
  type WebhookEndpointEntity,
} from '@app/db';
import { formatUtcSeconds } from '@app/domain';
import { encodeId } from '@zkpay/core';
import type { Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bodyOf,
  refusalOf,
  startApi,
  type Body,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';
import { eventually } from '../../../../test/eventually.js';
import { insertPayment } from '../../../../test/payments.js';
import { startRelay } from '../../../../test/relay.js';
import { startWebhookReceiver } from '../../../../test/webhook-receiver.js';
import {
  attemptOf,
  insertDelivery,
  insertEndpoint,
  insertEvent,
  readDelivery,
} from '../../../../test/webhooks.js';

interface ShownDelivery {
  readonly id: string;
  readonly endpoint_id: string;
  readonly status: string;
  readonly attempt_count: number;
  readonly last_status_code: number | null;
  readonly last_error: string | null;
}

interface ShownEvent {
  readonly id: string;
  readonly type: string;
  readonly payment: string | null;
  readonly deliveries: readonly ShownDelivery[];
}

interface EventPage {
  readonly data: readonly ShownEvent[];
  readonly next_cursor: string | null;
}

const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';
const CURSOR_AFTER_NUL = Buffer.from('{"list":"events","after":"\\u0000"}').toString('base64url');
const FINISHED = { status: 'failed', attempts: 1, nextAttemptAt: null } as const;

describe('events', () => {
  let api: TestApi;
  let merchant: TestMerchant;

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    merchant = await api.openMerchant();
    await api.dataSource.query('TRUNCATE events, webhook_endpoints CASCADE');
  });

  afterAll(async () => {
    await api.close();
  });

  const addEndpoint = (
    change: Partial<WebhookEndpointEntity> = {},
  ): Promise<WebhookEndpointEntity> =>
    insertEndpoint(api.dataSource, { merchantId: merchant.id, ...change });

  const addEvent = (change: Partial<EventEntity> = {}): Promise<EventEntity> =>
    insertEvent(api.dataSource, { merchantId: merchant.id, ...change });

  const addDelivery = (
    event: EventEntity,
    endpoint: WebhookEndpointEntity,
    change: Partial<WebhookDeliveryEntity> = FINISHED,
  ): Promise<DeliveryKey> => insertDelivery(api.dataSource, event, endpoint, change);

  const list = (query: Readonly<Record<string, string>> = {}): Promise<EventPage> =>
    bodyOf(merchant.owner.get(`/v2/events?${String(new URLSearchParams(query))}`), 200);

  const listIds = async (query: Readonly<Record<string, string>> = {}): Promise<string[]> =>
    (await list(query)).data.map(({ id }) => id);

  const resend = (event: Pick<EventEntity, 'id'>, body: Body = {}): PromiseLike<Response> =>
    merchant.owner.post(`/v2/events/${event.id}/resend`, body);

  const isOpen = async (key: DeliveryKey): Promise<boolean> => {
    const delivery = await readDelivery(api.dataSource, key);
    return delivery?.nextAttemptAt != null;
  };

  describe('in the list', () => {
    it('come newest first, with how each delivery stands', async () => {
      const { digest, idBytes } = await insertPayment(api.dataSource, { merchantId: merchant.id });
      const endpoint = await addEndpoint();
      const older = await addEvent({ digest, type: 'payment.seen' });
      const newer = await addEvent();
      await addDelivery(older, endpoint, {
        status: 'retrying',
        attempts: 1,
        attemptLog: [attemptOf({ statusCode: 500, error: 'http_500' })],
      });

      expect(await list()).toEqual({
        data: [
          {
            id: newer.id,
            type: 'destination.changed',
            created_at: formatUtcSeconds(newer.createdAt),
            payment: null,
            deliveries: [],
          },
          {
            id: older.id,
            type: 'payment.seen',
            created_at: formatUtcSeconds(older.createdAt),
            payment: encodeId(idBytes),
            deliveries: [
              {
                id: `${older.id}:${endpoint.id}`,
                endpoint_id: endpoint.id,
                envelope_version: 2,
                status: 'retrying',
                attempt_count: 1,
                last_status_code: 500,
                last_error: 'http_500',
              },
            ],
          },
        ],
        next_cursor: null,
      });
    });

    it('can be those of a payment, of an endpoint or of a type', async () => {
      const { digest, idBytes } = await insertPayment(api.dataSource, { merchantId: merchant.id });
      const endpoint = await addEndpoint();
      const ofPayment = await addEvent({ digest });
      const ofEndpoint = await addEvent();
      const ofType = await addEvent({ type: 'payment.seen' });
      await addDelivery(ofEndpoint, endpoint);

      expect(await listIds({ payment: encodeId(idBytes) })).toEqual([ofPayment.id]);
      expect(await listIds({ endpoint: endpoint.id })).toEqual([ofEndpoint.id]);
      expect(await listIds({ type: 'payment.seen' })).toEqual([ofType.id]);
    });

    it('can be those of real money or of test money', async () => {
      const real = await addEvent({ livemode: true });
      const test = await addEvent({ livemode: false });

      expect(await listIds({ livemode: 'true' })).toEqual([real.id]);
      expect(await listIds({ livemode: 'false' })).toEqual([test.id]);
      expect(await listIds()).toEqual([test.id, real.id]);
    });

    it('come in pages', async () => {
      const [first, second, third] = [await addEvent(), await addEvent(), await addEvent()];

      const page = await list({ limit: '2' });
      const rest = await list({ limit: '2', cursor: page.next_cursor ?? '' });

      expect(page.data.map(({ id }) => id)).toEqual([third.id, second.id]);
      expect(rest.data.map(({ id }) => id)).toEqual([first.id]);
      expect(rest.next_cursor).toBeNull();
    });

    it('come 50 at a time unless the caller says otherwise', async () => {
      await api.dataSource.query(
        `INSERT INTO events (id, type, merchant_id, livemode, data, dedupe_key)
         SELECT 'evt_' || lpad(n::text, 26, '0'), 'webhook.ping', $1, true, '{}', n
         FROM generate_series(1, 51) n`,
        [merchant.id],
      );

      expect(await listIds()).toHaveLength(50);
    });

    it.each([
      ['an unknown type', { type: 'payment.lost' }, 'type'],
      ['an endpoint that is no uuid', { endpoint: '1' }, 'endpoint'],
      ['a page that is too long', { limit: '101' }, 'limit'],
      ['a cursor from elsewhere', { cursor: 'e30' }, 'cursor'],
      ['a cursor that Postgres cannot read', { cursor: CURSOR_AFTER_NUL }, 'cursor'],
      ['an unknown filter', { payment_id: 'zkpay1' }, 'payment_id'],
    ])('are refused with %s', async (_case, query, param) => {
      const sent = merchant.owner.get(`/v2/events?${String(new URLSearchParams(query))}`);

      expect(await refusalOf(sent, 400)).toMatchObject({ code: 'invalid_request', param });
    });

    it('are refused with the cursor of another account', async () => {
      const other = await api.openMerchant();
      await insertEvent(api.dataSource, { merchantId: other.id });
      await insertEvent(api.dataSource, { merchantId: other.id });
      const { next_cursor: cursor } = await bodyOf<EventPage>(
        other.owner.get('/v2/events?limit=1'),
        200,
      );

      const sent = merchant.owner.get(`/v2/events?cursor=${cursor ?? ''}`);

      expect(await refusalOf(sent, 400)).toMatchObject({
        code: 'invalid_request',
        message: 'cursor must be a next_cursor that this list gave you.',
        param: 'cursor',
      });
    });

    it('are refused by payment and endpoint together', async () => {
      const { idBytes } = await insertPayment(api.dataSource, { merchantId: merchant.id });
      const { id } = await addEndpoint();
      const sent = merchant.owner.get(`/v2/events?payment=${encodeId(idBytes)}&endpoint=${id}`);

      expect((await refusalOf(sent, 400)).code).toBe('invalid_request');
    });

    it('are not found by a payment or an endpoint of someone else', async () => {
      const { idBytes } = await insertPayment(api.dataSource);
      const { id } = await insertEndpoint(api.dataSource);

      for (const [param, value] of [
        ['payment', encodeId(idBytes)],
        ['endpoint', id],
      ] as const) {
        expect(
          await refusalOf(merchant.owner.get(`/v2/events?${param}=${value}`), 404),
        ).toMatchObject({ code: 'not_found', param });
      }
    });
  });

  it('are shown one by one with the bytes that were sent and their attempts', async () => {
    const receiver = await startWebhookReceiver();
    const relay = await startRelay(api);
    const endpoint = await addEndpoint({ url: receiver.url });
    const event = await addEvent();
    await wakeRelay(api.dataSource.manager);

    const shown = await eventually(async () => {
      const found = await bodyOf<ShownEvent>(merchant.owner.get(`/v2/events/${event.id}`), 200);
      expect(found.deliveries).toMatchObject([{ status: 'delivered' }]);
      return found;
    });
    await relay.stop();
    await receiver.close();

    expect(shown).toEqual({
      id: event.id,
      type: 'destination.changed',
      created_at: formatUtcSeconds(event.createdAt),
      payment: null,
      bodies: { 2: receiver.received[0]?.body.toString() },
      deliveries: [
        {
          id: `${event.id}:${endpoint.id}`,
          endpoint_id: endpoint.id,
          envelope_version: 2,
          status: 'delivered',
          attempt_count: 1,
          last_status_code: 204,
          last_error: null,
          attempts: [
            {
              attempt: 1,
              at: expect.stringMatching(/Z$/) as string,
              status_code: 204,
              duration_ms: expect.any(Number) as number,
              error: null,
              signer_address: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/) as string,
            },
          ],
        },
      ],
    });
  });

  it('are shown one by one with the last answer of each delivery, and those before it', async () => {
    const event = await addEvent();
    await addDelivery(event, await addEndpoint(), {
      status: 'delivered',
      attempts: 2,
      attemptLog: [attemptOf({ error: 'timeout' }), attemptOf({ attempt: 2, statusCode: 204 })],
      nextAttemptAt: null,
    });

    expect(await bodyOf(merchant.owner.get(`/v2/events/${event.id}`), 200)).toMatchObject({
      deliveries: [
        {
          last_status_code: 204,
          last_error: null,
          attempts: [
            { attempt: 1, error: 'timeout' },
            { attempt: 2, status_code: 204 },
          ],
        },
      ],
    });
  });

  it('do not tell how many events there are in all accounts', async () => {
    await api.dataSource.query('ALTER TABLE events ALTER COLUMN seq RESTART WITH 123456789000');
    const endpoint = await addEndpoint();
    const event = await addEvent();
    await addDelivery(await addEvent(), endpoint);

    const page = await list({ limit: '1' });
    const answers = [
      page,
      Buffer.from(page.next_cursor ?? '', 'base64url').toString(),
      await bodyOf(resend(event), 202),
      await bodyOf(merchant.owner.get(`/v2/events/${event.id}`), 200),
    ];

    expect(JSON.stringify(answers)).toContain(event.id);
    expect(JSON.stringify(answers)).not.toContain('123456789');
  });

  it.each([
    ['of someone else', { merchantId: null }],
    ['that only open checkouts are told', { type: 'payment.state_changed' }],
  ])('%s are neither shown nor sent again', async (_case, change) => {
    const event = await addEvent(change);
    await addEndpoint();

    for (const sent of [merchant.owner.get(`/v2/events/${event.id}`), resend(event)]) {
      expect((await refusalOf(sent, 404)).code).toBe('not_found');
    }
  });

  describe('sent again', () => {
    it('arrive with the same id and the same bytes', async () => {
      const receiver = await startWebhookReceiver();
      const relay = await startRelay(api);
      const endpoint = await addEndpoint({ url: receiver.url });
      const event = await addEvent({ fannedOutAt: new Date() });

      const { deliveries } = await bodyOf<{ deliveries: string[] }>(resend(event), 202);
      await eventually(() => {
        expect(receiver.received).toHaveLength(1);
      });
      await eventually(async () => {
        await bodyOf(resend(event), 202);
      });
      await eventually(() => {
        expect(receiver.received).toHaveLength(2);
      });
      await relay.stop();
      await receiver.close();

      const [first, second] = receiver.received;
      expect(deliveries).toEqual([`${event.id}:${endpoint.id}`]);
      expect(second?.headers['webhook-id']).toBe(event.id);
      expect(second?.body).toEqual(first?.body);
    });

    it('go to the endpoints that they went to', async () => {
      const [went, another] = [await addEndpoint(), await addEndpoint()];
      const event = await addEvent();
      const key = await addDelivery(event, went);

      await bodyOf(resend(event), 202);

      expect(await isOpen(key)).toBe(true);
      expect(await isOpen({ ...key, endpointId: another.id })).toBe(false);
    });

    it('go to every endpoint when they went to none', async () => {
      const [one, two] = [await addEndpoint(), await addEndpoint()];
      const event = await addEvent();

      const { deliveries } = await bodyOf<{ deliveries: string[] }>(resend(event), 202);

      expect(deliveries.toSorted()).toEqual(
        [one, two].map(({ id }) => `${event.id}:${id}`).toSorted(),
      );
    });

    it('go only to a per-payment override when an event went nowhere yet', async () => {
      await addEndpoint();
      const { digest } = await insertPayment(api.dataSource, { merchantId: merchant.id });
      const inline = await insertEndpoint(api.dataSource, {
        merchantId: null,
        paymentDigest: digest,
      });
      const event = await addEvent({ digest });

      const { deliveries } = await bodyOf<{ deliveries: string[] }>(resend(event), 202);

      expect(deliveries).toEqual([`${event.id}:${inline.id}`]);
    });

    it('go to one endpoint alone when it is named, also to a new one', async () => {
      const [went, added] = [await addEndpoint(), await addEndpoint()];
      const event = await addEvent();
      const key = await addDelivery(event, went);

      await bodyOf(resend(event, { endpoint_id: added.id }), 202);

      expect(await isOpen(key)).toBe(false);
      expect(await isOpen({ ...key, endpointId: added.id })).toBe(true);
    });

    it('leave out endpoints that cannot take them now', async () => {
      const [ready, disabled, trying] = [
        await addEndpoint(),
        await addEndpoint({ status: 'disabled' }),
        await addEndpoint(),
      ];
      const event = await addEvent();
      await addDelivery(event, ready);
      await addDelivery(event, disabled);
      await addDelivery(event, trying, {});

      expect(await bodyOf(resend(event), 202)).toEqual({
        deliveries: [`${event.id}:${ready.id}`],
      });
    });

    it('are refused while the last delivery still goes on', async () => {
      const event = await addEvent();
      const endpoint = await addEndpoint();
      await addDelivery(event, endpoint, {});

      for (const body of [{}, { endpoint_id: endpoint.id }]) {
        expect((await refusalOf(resend(event, body), 409)).code).toBe('delivery_in_progress');
      }
    });

    it('start only one delivery when two callers ask at once', async () => {
      const event = await addEvent();
      await addDelivery(event, await addEndpoint());

      const answers = await Promise.all([resend(event), resend(event), resend(event)]);

      expect(answers.map(({ status }) => status).toSorted()).toEqual([202, 409, 409]);
    });

    it('are refused for an endpoint that takes nothing', async () => {
      const disabled = await addEndpoint({ status: 'disabled' });
      const deleted = await addEndpoint({ status: 'disabled', deletedAt: new Date() });
      const foreign = await insertEndpoint(api.dataSource);
      const event = await addEvent();
      await addDelivery(event, deleted);

      for (const endpointId of [disabled.id, deleted.id, foreign.id, UNKNOWN_ID]) {
        expect((await refusalOf(resend(event, { endpoint_id: endpointId }), 409)).code).toBe(
          'endpoint_inactive',
        );
      }
      expect((await refusalOf(resend(event), 409)).code).toBe('endpoint_inactive');
    });

    it('are refused when the merchant has no endpoint', async () => {
      expect((await refusalOf(resend(await addEvent()), 404)).code).toBe('not_found');
    });

    it('are refused with an endpoint that is no uuid', async () => {
      const refusal = await refusalOf(resend(await addEvent(), { endpoint_id: '1' }), 400);

      expect(refusal).toMatchObject({ code: 'invalid_request', param: 'endpoint_id' });
    });

    it('are limited to 60 an hour, and those that were refused do not count', async () => {
      const event = await addEvent();
      const endpoint = await addEndpoint();
      const key = await addDelivery(event, endpoint);
      const finish = () =>
        api.dataSource.query(
          `UPDATE webhook_deliveries SET status = 'failed', next_attempt_at = NULL
           WHERE event_seq = $1`,
          [key.eventSeq],
        );

      for (let i = 0; i < 60; i += 1) {
        await bodyOf(resend(event), 202);
        await refusalOf(resend(event), 409);
        await finish();
      }
      const sent = await resend(event);

      expect((await refusalOf(Promise.resolve(sent), 429)).code).toBe('rate_limited');
      expect(Number(sent.headers['retry-after'])).toBeGreaterThan(3_000);
      expect(await isOpen(key)).toBe(false);
    });

    it('are refused while Valkey cannot count them', async () => {
      const event = await addEvent();
      const key = await addDelivery(event, await addEndpoint());
      const count = vi.spyOn(api.redis, 'eval').mockRejectedValue(new Error('Connection is closed.'));

      const refusal = await refusalOf(resend(event), 503);
      count.mockRestore();

      expect(refusal.code).toBe('service_unavailable');
      expect(await isOpen(key)).toBe(false);
    });
  });
});
