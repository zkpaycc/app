import { MerchantActionEntity, WebhookEndpointEntity } from '@app/db';
import type { RelayModule } from '@app/relay';
import type { Response } from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bodyOf,
  refusalOf,
  startApi,
  type Body,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';
import { sendDuring } from '../../../../test/concurrent-writers.js';
import { eventually } from '../../../../test/eventually.js';
import { startRelay } from '../../../../test/relay.js';
import { startWebhookReceiver, type WebhookReceiver } from '../../../../test/webhook-receiver.js';
import {
  insertDelivery,
  insertEndpoint,
  insertEvent,
  readDelivery,
} from '../../../../test/webhooks.js';

interface ShownEndpoint {
  readonly id: string;
  readonly url: string;
  readonly pending_url: string | null;
  readonly status: string;
  readonly types: readonly string[] | null;
  readonly failing_since: string | null;
}

const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

describe('webhook endpoints', () => {
  let api: TestApi;
  let relay: RelayModule;
  let merchant: TestMerchant;
  let receiver: WebhookReceiver;

  beforeAll(async () => {
    api = await startApi();
    relay = await startRelay(api);
  });

  beforeEach(async () => {
    merchant = await api.openMerchant();
    await skipEventsOfNewAccount();
    receiver = await startWebhookReceiver();
  });

  afterEach(async () => {
    await receiver.close();
  });

  afterAll(async () => {
    await relay.stop();
    await api.close();
  });

  const skipEventsOfNewAccount = () =>
    api.dataSource.query('UPDATE events SET fanned_out_at = now() WHERE fanned_out_at IS NULL');

  const create = async (endpoint: Body = { url: receiver.url }): Promise<Response> =>
    merchant.owner.post('/v2/webhook-endpoints', {
      ...endpoint,
      ...(await merchant.owner.sign('webhook_endpoint.create', endpoint)),
    });

  const change = async (id: string, changed: Body): Promise<Response> =>
    merchant.owner.patch(`/v2/webhook-endpoints/${id}`, {
      ...changed,
      ...(await merchant.owner.sign('webhook_endpoint.update', { endpoint_id: id, ...changed })),
    });

  const remove = async (id: string): Promise<Response> => {
    const signed = await merchant.owner.sign('webhook_endpoint.delete', { endpoint_id: id });
    return merchant.owner.delete(`/v2/webhook-endpoints/${id}`).set({
      'x-zkpay-action-nonce': signed.action_nonce,
      'x-zkpay-action-signature': signed.action_signature,
    });
  };

  const list = async (): Promise<ShownEndpoint[]> => {
    const { data } = await bodyOf<{ data: ShownEndpoint[] }>(
      merchant.owner.get('/v2/webhook-endpoints'),
      200,
    );
    return data;
  };

  const addActive = (
    changed: Partial<WebhookEndpointEntity> = {},
  ): Promise<WebhookEndpointEntity> =>
    insertEndpoint(api.dataSource, { merchantId: merchant.id, url: receiver.url, ...changed });

  const listReceivedTypes = (from = receiver): unknown[] =>
    from.received.map(({ body }) => (JSON.parse(body.toString()) as { type: string }).type);

  describe('adding one', () => {
    it('keeps it once its URL has answered a ping', async () => {
      const created = await bodyOf<ShownEndpoint>(
        create({ url: receiver.url, types: ['payment.seen', 'payment.confirmed'] }),
        201,
      );

      expect(created).toEqual({
        id: expect.any(String) as string,
        url: receiver.url,
        pending_url: null,
        envelope_version: 2,
        status: 'active',
        types: ['payment.confirmed', 'payment.seen'],
        failing_since: null,
        created_at: expect.any(String) as string,
        updated_at: expect.any(String) as string,
      });
      expect(await list()).toEqual([created]);
      expect(listReceivedTypes()).toEqual(['webhook.ping']);
    });

    it('forgets it when its URL refuses the ping', async () => {
      receiver.answerWith(500);

      expect((await refusalOf(create(), 422)).code).toBe('endpoint_unreachable');

      expect(await list()).toEqual([]);
    });

    it('takes the same Idempotency-Key again once its URL answers', async () => {
      const send = async (): Promise<Response> =>
        merchant.owner
          .post('/v2/webhook-endpoints', {
            url: receiver.url,
            ...(await merchant.owner.sign('webhook_endpoint.create', { url: receiver.url })),
          })
          .set('Idempotency-Key', `add-${merchant.id}`);
      receiver.answerWith(500);
      await refusalOf(send(), 422);
      receiver.answerWith(204);

      await bodyOf(send(), 201);
    });

    it('refuses a URL that is not public, and calls nobody', async () => {
      const refusal = await refusalOf(create({ url: 'https://10.1.2.3/webhooks' }), 422);

      expect(refusal).toMatchObject({ code: 'webhook_url_not_allowed', param: 'url' });
      expect(await list()).toEqual([]);
    });

    it.each([
      ['no URL', { url: undefined }, 'url'],
      ['a URL that is too long', { url: `https://shop.example/${'x'.repeat(2_048)}` }, 'url'],
      ['an empty list of types', { types: [] }, 'types'],
      ['an unknown type', { types: ['payment.lost'] }, 'types[0]'],
      ['a type twice', { types: ['payment.seen', 'payment.seen'] }, 'types'],
      ['an unknown field', { envelope_version: 2 }, 'envelope_version'],
    ])('refuses %s', async (_case, changed, param) => {
      const sent = merchant.owner.post('/v2/webhook-endpoints', { url: receiver.url, ...changed });

      expect(await refusalOf(sent, 400)).toMatchObject({ code: 'invalid_request', param });
    });

    it('refuses more than 20, without a ping', async () => {
      for (let i = 0; i < 20; i += 1) await addActive();

      expect((await refusalOf(create(), 409)).code).toBe('too_many_endpoints');

      expect(receiver.received).toEqual([]);
    });
  });

  describe('changing one', () => {
    let next: WebhookReceiver;

    beforeEach(async () => {
      next = await startWebhookReceiver();
    });

    afterEach(async () => {
      await next.close();
    });

    it('moves it to a new URL once that has answered a ping', async () => {
      const { id } = await addActive();

      const changed = await bodyOf<ShownEndpoint>(change(id, { url: next.url }), 200);

      expect(changed).toMatchObject({ id, url: next.url, pending_url: null, status: 'active' });
      expect(listReceivedTypes(next)).toEqual(['webhook.ping']);
      expect(receiver.received).toEqual([]);
    });

    it('stays with the old URL and old event types when the new URL refuses the ping', async () => {
      const { id } = await addActive({ types: ['payment.seen'] });
      next.answerWith(500);

      expect(
        (await refusalOf(change(id, { url: next.url, types: ['payment.confirmed'] }), 422)).code,
      ).toBe('endpoint_unreachable');

      expect(await list()).toMatchObject([
        { url: receiver.url, pending_url: null, types: ['payment.seen'] },
      ]);
    });

    it('switches URL and event types atomically once the new URL answers the ping', async () => {
      const { id } = await addActive({ types: ['payment.seen'] });

      const changed = await bodyOf<ShownEndpoint>(
        change(id, { url: next.url, types: ['payment.confirmed'] }),
        200,
      );

      expect(changed).toMatchObject({
        id,
        url: next.url,
        pending_url: null,
        types: ['payment.confirmed'],
        status: 'active',
      });
    });

    it('changes the event types without a ping', async () => {
      const { id } = await addActive();

      const some = await bodyOf<ShownEndpoint>(change(id, { types: ['payment.seen'] }), 200);
      const all = await bodyOf<ShownEndpoint>(change(id, { types: null }), 200);

      expect([some.types, all.types]).toEqual([['payment.seen'], null]);
      expect(receiver.received).toEqual([]);
    });

    it('does not ping the URL that is in use already', async () => {
      const { id } = await addActive();

      await bodyOf(change(id, { url: receiver.url }), 200);

      expect(receiver.received).toEqual([]);
    });

    it('refuses a URL that is not public', async () => {
      const { id } = await addActive();

      const refusal = await refusalOf(change(id, { url: 'https://10.1.2.3/webhooks' }), 422);

      expect(refusal).toMatchObject({ code: 'webhook_url_not_allowed', param: 'url' });
    });

    it('keeps what the relay writes at the same moment', async () => {
      const { id } = await addActive();
      const signed = await merchant.owner.sign('webhook_endpoint.update', {
        endpoint_id: id,
        types: ['payment.seen'],
      });

      const [changed] = await sendDuring(
        api.dataSource,
        (manager) =>
          manager.update(WebhookEndpointEntity, { id }, {
            status: 'failing',
            failingSince: new Date('2026-01-01T00:00:00Z'),
          }),
        [
          () =>
            merchant.owner.patch(`/v2/webhook-endpoints/${id}`, {
              types: ['payment.seen'],
              ...signed,
            }),
        ],
      );

      expect(changed?.body).toMatchObject({
        types: ['payment.seen'],
        status: 'failing',
        failing_since: '2026-01-01T00:00:00Z',
      });
    });
  });

  it('rejects a URL that does not answer within five seconds and leaves no dangling state', async () => {
    const { id } = await addActive({ url: 'https://hooks.example.com/zkpay' });
    receiver.answerWith(null);

    const [created, changed] = await Promise.all([
      refusalOf(create(), 422),
      refusalOf(change(id, { url: receiver.url }), 422),
    ]);

    expect(created.code).toBe('endpoint_unreachable');
    expect(changed.code).toBe('endpoint_unreachable');
    expect(await list()).toMatchObject([
      {
        id,
        url: 'https://hooks.example.com/zkpay',
        pending_url: null,
        status: 'active',
      },
    ]);
  }, 15_000);

  describe('deleting one', () => {
    it('ends what is still to be sent to it', async () => {
      const endpoint = await addActive();
      const event = await insertEvent(api.dataSource, {
        merchantId: merchant.id,
        fannedOutAt: new Date(),
      });
      const later = new Date(Date.now() + 3_600_000);
      const waiting = await insertDelivery(api.dataSource, event, endpoint, {
        status: 'retrying',
        nextAttemptAt: later,
      });

      expect((await remove(endpoint.id)).status).toBe(204);

      expect(await list()).toEqual([]);
      expect(await readDelivery(api.dataSource, waiting)).toMatchObject({
        status: 'failed',
        nextAttemptAt: null,
      });
    });

    it('keeps what the owner signed', async () => {
      const { id } = await addActive();

      await remove(id);

      const signed = await api.dataSource.manager.findOneByOrFail(MerchantActionEntity, {
        merchantId: merchant.id,
        action: 'webhook_endpoint.delete',
      });
      expect(signed.params).toEqual({ endpoint_id: id });
    });
  });

  describe('a test ping', () => {
    const sendPing = (id: string): Promise<{ event_id: string }> =>
      bodyOf(merchant.owner.post(`/v2/webhook-endpoints/${id}/ping`), 202);

    it('turns a failing endpoint back on', async () => {
      const failed = new Date('2026-01-01T00:00:00Z');
      const { id } = await addActive({
        status: 'failing',
        failingSince: failed,
      });

      const answer = await sendPing(id);

      expect(answer).toEqual({
        event_id: expect.stringMatching(/^evt_/) as string,
        endpoint_id: id,
        status: 'queued',
      });
      await eventually(async () => {
        expect(await list()).toMatchObject([{ status: 'active', failing_since: null }]);
      });
      expect(receiver.received[0]?.headers['webhook-id']).toBe(answer.event_id);
    });

    it('goes to the URL in use, also while a new one waits for its answer', async () => {
      const { id } = await addActive({ pendingUrl: 'https://hooks.example.com/next' });

      await sendPing(id);

      await eventually(() => {
        expect(listReceivedTypes()).toEqual(['webhook.ping']);
      });
      expect(await list()).toMatchObject([{ pending_url: 'https://hooks.example.com/next' }]);
    });
  });

  describe('of someone else', () => {
    const routes: [string, (id: string) => PromiseLike<Response>][] = [
      ['PATCH', (id) => merchant.owner.patch(`/v2/webhook-endpoints/${id}`, { types: null })],
      ['DELETE', (id) => merchant.owner.delete(`/v2/webhook-endpoints/${id}`)],
      ['ping', (id) => merchant.owner.post(`/v2/webhook-endpoints/${id}/ping`)],
    ];

    it.each(routes)('look to %s as if they did not exist', async (_name, send) => {
      const { id } = await insertEndpoint(api.dataSource);

      for (const unknown of [id, UNKNOWN_ID]) {
        expect((await refusalOf(send(unknown), 404)).code).toBe('not_found');
      }
    });

    it.each(routes)('are refused by %s when the id is no uuid', async (_name, send) => {
      expect(await refusalOf(send('1'), 400)).toMatchObject({
        code: 'invalid_request',
        param: 'id',
      });
    });
  });

  it('are changed only with the signature of the owner', async () => {
    const { id } = await addActive();
    const path = `/v2/webhook-endpoints/${id}`;

    for (const sent of [
      merchant.owner.post('/v2/webhook-endpoints', { url: receiver.url }),
      merchant.owner.patch(path, { url: receiver.url }),
      merchant.owner.delete(path),
    ]) {
      expect((await refusalOf(sent, 403)).code).toBe('action_signature_required');
    }
    expect(await list()).toMatchObject([{ id, pending_url: null, types: null }]);
  });
});
