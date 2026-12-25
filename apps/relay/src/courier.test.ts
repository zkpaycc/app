import {
  WebhookAttemptEntity,
  WebhookEndpointEntity,
  type DeliveryKey,
  type EventEntity,
} from '@app/db';
import { LocalDevKeyBackend, SigningService } from '@app/signing';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { verifyWebhook } from '@zkpay/sdk/webhooks';
import type { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../test/eventually.js';
import { openEmptyDatabase } from '../../../test/stores.js';
import { startWebhookReceiver, type WebhookReceiver } from '../../../test/webhook-receiver.js';
import {
  insertDelivery,
  insertEndpoint,
  insertEvent,
  readDelivery,
} from '../../../test/webhooks.js';
import { Courier, SignatureError } from './courier.js';

const SIGNER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const SIGNER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

describe('Courier', () => {
  let dataSource: DataSource;
  let receiver: WebhookReceiver;
  let signing: SigningService;
  let courier: Courier;
  let endpoint: WebhookEndpointEntity;
  let event: EventEntity;
  let key: DeliveryKey;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    receiver = await startWebhookReceiver();
    signing = new SigningService({
      backend: new LocalDevKeyBackend({ secp256k1Keys: { a: SIGNER_KEY }, nodeEnv: 'test' }),
      registry: createRegistryClient(getSnapshot()),
      webhookKeyIds: ['a'],
    });
    courier = new Courier({ dataSource, signing, allowLocalhost: true });
    endpoint = await insertEndpoint(dataSource, { url: receiver.url });
    event = await insertEvent(dataSource, { merchantId: endpoint.merchantId });
    key = await insertDelivery(dataSource, event, endpoint);
  });

  afterEach(async () => {
    courier.close();
    await receiver.close();
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const deliverNext = (): Promise<void> => courier.deliverNext('answering', endpoint.id);

  const listAttempts = (): Promise<WebhookAttemptEntity[]> =>
    dataSource.manager.findBy(WebhookAttemptEntity, key);

  it('sends what the SDK takes for a webhook of ours', async () => {
    await deliverNext();

    const [sent] = receiver.received;
    if (sent === undefined) throw new Error('nothing was sent');
    expect(sent.headers).toMatchObject({
      'content-type': 'application/json',
      'user-agent': 'zkpay-webhooks/2',
    });
    const webhook = await verifyWebhook(sent.body, sent.headers, {
      signers: [SIGNER],
      expectedMerchantId: endpoint.merchantId ?? '',
      pinnedDestinations: {},
    });
    expect(webhook).toMatchObject({
      signer: SIGNER,
      event: { id: event.id, type: 'destination.changed', version: 2 },
    });
  });

  it('notes how the receiver answered, how long it took and who signed', async () => {
    await deliverNext();

    expect(await listAttempts()).toMatchObject([
      { attempt: 1, statusCode: 204, error: null, signerAddress: SIGNER },
    ]);
    expect((await readDelivery(dataSource, key))?.status).toBe('delivered');
  });

  it('uses the connection of the last webhook for the next one', async () => {
    const next = await insertEvent(dataSource, { merchantId: endpoint.merchantId });
    await insertDelivery(dataSource, next, endpoint);

    await deliverNext();
    await deliverNext();

    expect(receiver.received).toHaveLength(2);
    expect(receiver.connections).toHaveLength(1);
  });

  it.each([
    [500, 'http_500'],
    [302, 'redirect_not_followed'],
  ])('takes an answer of %i as a failure', async (status, error) => {
    receiver.answerWith(status);

    await deliverNext();

    expect(await listAttempts()).toMatchObject([{ error }]);
    expect((await readDelivery(dataSource, key))?.status).toBe('retrying');
  });

  it('notes that nobody was there', async () => {
    await receiver.close();

    await deliverNext();

    expect(await listAttempts()).toMatchObject([{ statusCode: null, error: 'network_error' }]);
  });

  it('signs every attempt anew', async () => {
    receiver.answerWith(500);
    await deliverNext();
    await dataSource.query(
      'UPDATE webhook_deliveries SET next_attempt_at = now() WHERE event_seq = $1',
      [event.seq],
    );
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
    await courier.deliverNext('failing', endpoint.id);
    vi.useRealTimers();

    const headers = receiver.received.map((webhook) => webhook.headers);
    expect(new Set(headers.map((sent) => sent['webhook-id'])).size).toBe(1);
    expect(new Set(headers.map((sent) => sent['webhook-timestamp'])).size).toBe(2);
    expect(new Set(headers.map((sent) => sent['webhook-signature'])).size).toBe(2);
  });

  it('sends one webhook at a time, and none when nothing is due', async () => {
    const second = await insertEvent(dataSource, { merchantId: endpoint.merchantId });
    await insertDelivery(dataSource, second, endpoint);

    await deliverNext();
    expect(receiver.received).toHaveLength(1);

    await deliverNext();
    await deliverNext();
    expect(receiver.received).toHaveLength(2);
  });

  it('gives up at once on an event that is too large, and does not blame the endpoint', async () => {
    const metadata = { note: 'x'.repeat(70_000) };
    await dataSource.query(`UPDATE events SET type = 'payment.seen', data = $2 WHERE seq = $1`, [
      event.seq,
      { payment: { metadata, transfers: [], settlements: [], exceptions: [], received: {} } },
    ]);

    await deliverNext();

    expect(receiver.received).toEqual([]);
    expect(await listAttempts()).toMatchObject([{ attempt: 1, error: 'body_too_large' }]);
    expect((await readDelivery(dataSource, key))?.status).toBe('failed');
    const { failingSince } = await dataSource.manager.findOneByOrFail(WebhookEndpointEntity, {
      id: endpoint.id,
    });
    expect(failingSince).toBeNull();
  });

  describe('when it cannot sign', () => {
    it.each<[string, () => Promise<never>]>([
      ['fails', () => Promise.reject(new Error('quota exceeded'))],
      ['never answers', () => new Promise<never>(() => {})],
    ])('gives the delivery back as if nothing had happened: the signer %s', async (_case, sign) => {
      vi.spyOn(signing, 'signWebhook').mockImplementation(sign);

      await expect(deliverNext()).rejects.toThrow(SignatureError);

      expect(receiver.received).toEqual([]);
      expect(await listAttempts()).toEqual([]);
      const delivery = await readDelivery(dataSource, key);
      expect(delivery).toMatchObject({ status: 'pending', attempts: 0 });
      expect(Number(delivery?.nextAttemptAt)).toBeLessThanOrEqual(Date.now());
    });
  });

  it('gives a delivery back that is cut off because the process stops', async () => {
    receiver.answerWith(null);
    const delivering = deliverNext();
    await eventually(() => {
      expect(receiver.received).toHaveLength(1);
    });

    courier.cutOff();

    await delivering;
    expect(await listAttempts()).toEqual([]);
    expect(await readDelivery(dataSource, key)).toMatchObject({ status: 'pending', attempts: 0 });
  });
});
