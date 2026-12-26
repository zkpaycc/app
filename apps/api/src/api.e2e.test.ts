import { setTimeout as sleep } from 'node:timers/promises';
import { EventEntity, MerchantActionEntity, WebhookDeliveryEntity } from '@app/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bodyOf,
  refusalOf,
  startApi,
  type Body,
  type TestApi,
  type TestMerchant,
} from '../../../test/api.js';

describe('webhook endpoints and events', () => {
  let api: TestApi;
  let merchant: TestMerchant;

  beforeAll(async () => {
    api = await startApi();
    merchant = await api.openMerchant();
  });

  afterAll(async () => {
    await api.close();
  });

  const create = async (params: Body) =>
    merchant.owner.post('/v2/webhook-endpoints', {
      ...params,
      ...(await merchant.owner.sign('webhook_endpoint.create', params)),
    });

  const answerNextPing = async (answer: Body): Promise<void> => {
    const newest = async (): Promise<{ id: string; endpointId: string } | undefined> => {
      const [ping] = await api.dataSource.query<{ id: string; endpointId: string }[]>(
        `SELECT id, data->>'endpoint_id' AS "endpointId" FROM events
         WHERE type = 'webhook.ping' ORDER BY seq DESC LIMIT 1`,
      );
      return ping;
    };
    const before = await newest();
    for (let ping = before; ; ping = await newest()) {
      if (ping !== undefined && ping.id !== before?.id) {
        if (answer['ok'] === true) {
          await api.dataSource.query(`UPDATE webhook_endpoints SET status = 'active' WHERE id = $1`, [
            ping.endpointId,
          ]);
        }
        await api.redis.set(`webhook:ping:${ping.id}`, JSON.stringify(answer), 'EX', 60);
        return;
      }
      await sleep(25);
    }
  };

  const listEndpoints = async (): Promise<unknown[]> =>
    (await bodyOf<{ data: unknown[] }>(merchant.owner.get('/v2/webhook-endpoints'), 200)).data;

  it('adds an endpoint that answers a ping, and sends an event to it again', async () => {
    const types = ['payment.confirmed', 'payment.forwarded'];
    const [added] = await Promise.all([
      create({ url: 'http://127.0.0.1:45555/webhooks', types }),
      answerNextPing({ ok: true, status_code: 200 }),
    ]);
    const { id: endpointId } = added.body as { id: string };
    expect(added).toMatchObject({ status: 201, body: { status: 'active', types } });
    expect(await listEndpoints()).toMatchObject([{ id: endpointId, status: 'active' }]);

    const event = await api.dataSource
      .getRepository(EventEntity)
      .findOneByOrFail({ merchantId: merchant.id, type: 'destination.changed' });
    await api.dataSource.getRepository(WebhookDeliveryEntity).save({
      eventSeq: event.seq,
      endpointId,
      attempt: 5,
      status: 'failed',
      statusCode: 500,
      durationMs: 42,
      error: 'http_500',
      signerAddress: null,
    });
    const { data: events } = await bodyOf<{ data: unknown[] }>(
      merchant.owner.get('/v2/events'),
      200,
    );
    expect(events).toContainEqual(expect.objectContaining({ id: event.id }));
    expect(await bodyOf(merchant.owner.get(`/v2/events/${event.id}`), 200)).toMatchObject({
      bodies: { 2: expect.any(String) as string },
      deliveries: [{ status: 'failed' }],
    });
    const { deliveries } = await bodyOf<{ deliveries: string[] }>(
      merchant.owner.post(`/v2/events/${event.id}/resend`, { endpoint_id: endpointId }),
      202,
    );
    expect(deliveries).toHaveLength(1);

    const params = { endpoint_id: endpointId };
    const signed = await merchant.owner.sign('webhook_endpoint.delete', params);
    await merchant.owner
      .delete(`/v2/webhook-endpoints/${endpointId}`)
      .set('X-Zkpay-Action-Nonce', signed.action_nonce)
      .set('X-Zkpay-Action-Signature', signed.action_signature)
      .expect(204);
    expect(await listEndpoints()).toEqual([]);
    const action = await api.dataSource
      .getRepository(MerchantActionEntity)
      .findOneByOrFail({ merchantId: merchant.id, action: 'webhook_endpoint.delete' });
    expect(action.params).toEqual(params);
  });

  it('refuses an endpoint that does not answer', async () => {
    const [refused] = await Promise.all([
      create({ url: 'http://127.0.0.1:45556/dead' }),
      answerNextPing({ ok: false, error: 'connection_refused' }),
    ]);

    expect(await refusalOf(Promise.resolve(refused), 422)).toMatchObject({
      code: 'endpoint_unreachable',
    });
  });
});
