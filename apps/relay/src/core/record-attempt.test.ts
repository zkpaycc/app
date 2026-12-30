import {
  WebhookDeliveryEntity,
  WebhookEndpointEntity,
  closeDeliveries,
  openDeliveries,
  openPing,
  type DeliveryKey,
} from '@app/db';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sendDuring, waitForBlocked } from '../../../../test/concurrent-writers.js';
import { insertPayment } from '../../../../test/payments.js';
import { openEmptyDatabase } from '../../../../test/stores.js';
import {
  attemptOf,
  insertDelivery,
  insertEndpoint,
  insertEvent,
  readDelivery,
} from '../../../../test/webhooks.js';
import { takeDelivery, type TakenDelivery } from './delivery-store.js';
import type { Lane } from './lanes.js';
import { recordAttempt, recordVerificationDeferred, type Attempt } from './record-attempt.js';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * HOUR_MS;
const SIGNER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ANSWERED: Attempt = { statusCode: 204, error: null, durationMs: 35, signerAddress: SIGNER };
const REFUSED: Attempt = { ...ANSWERED, statusCode: 500, error: 'http_500' };

describe('recordAttempt', () => {
  let dataSource: DataSource;
  let endpoint: WebhookEndpointEntity;
  let key: DeliveryKey;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const setUp = async (
    change: Partial<WebhookEndpointEntity> = {},
    delivery: Partial<WebhookDeliveryEntity> = {},
  ): Promise<void> => {
    endpoint = await insertEndpoint(dataSource, change);
    const event = await insertEvent(dataSource, { merchantId: endpoint.merchantId });
    key = await insertDelivery(dataSource, event, endpoint, delivery);
  };

  const take = async (lane: Lane = 'answering', receiver = endpoint.id): Promise<TakenDelivery> => {
    const taken = await takeDelivery(dataSource.manager, lane, receiver);
    if (taken === null) throw new Error('nothing is due');
    return taken;
  };

  const record = (taken: TakenDelivery, attempt: Attempt): Promise<void> =>
    recordAttempt(dataSource, taken, attempt);

  const makeDue = (): Promise<unknown> =>
    dataSource.query('UPDATE webhook_deliveries SET next_attempt_at = now() WHERE event_seq = $1', [
      key.eventSeq,
    ]);

  const listAttempts = async () => (await readDelivery(dataSource, key))?.attemptLog;

  const reload = (): Promise<WebhookEndpointEntity> =>
    dataSource.manager.findOneByOrFail(WebhookEndpointEntity, { id: endpoint.id });

  describe('of an event', () => {
    beforeEach(async () => {
      await setUp();
    });

    it('ends the delivery once the receiver took it', async () => {
      await record(await take(), ANSWERED);

      expect(await readDelivery(dataSource, key)).toMatchObject({
        status: 'delivered',
        nextAttemptAt: null,
      });
      expect(await listAttempts()).toMatchObject([{ attempt: 1, ...ANSWERED }]);
    });

    it('notes when the attempt ended', async () => {
      const taken = await take();
      const before = Date.now();

      await record(taken, ANSWERED);

      const [logged] = (await listAttempts()) ?? [];
      const at = Date.parse(logged?.at ?? '');
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(Date.now());
    });

    it('leaves the delivery for its next attempt after a failure', async () => {
      const taken = await take();
      const before = await readDelivery(dataSource, key);
      await record(taken, REFUSED);

      expect(await readDelivery(dataSource, key)).toMatchObject({
        status: 'retrying',
        nextAttemptAt: before?.nextAttemptAt,
      });
      expect(await listAttempts()).toMatchObject([{ attempt: 1, ...REFUSED }]);
    });

    it('gives up after the last attempt', async () => {
      await record({ ...(await take()), isLast: true }, REFUSED);

      expect(await readDelivery(dataSource, key)).toMatchObject({
        status: 'failed',
        nextAttemptAt: null,
      });
    });

    it('believes a late success, whatever the attempt after it says', async () => {
      const slow = await take();
      await makeDue();
      const second = await take();

      await record(slow, ANSWERED);
      await record(second, REFUSED);

      expect((await readDelivery(dataSource, key))?.status).toBe('delivered');
      expect(await listAttempts()).toMatchObject([
        { attempt: 1, ...ANSWERED },
        { attempt: 2, ...REFUSED },
      ]);
    });

    it('logs a late attempt before the one after it', async () => {
      const slow = await take();
      await makeDue();
      const second = await take();

      await record(second, ANSWERED);
      await record(slow, REFUSED);

      expect((await readDelivery(dataSource, key))?.status).toBe('delivered');
      expect(await listAttempts()).toMatchObject([
        { attempt: 1, ...REFUSED },
        { attempt: 2, ...ANSWERED },
      ]);
    });

    it('logs both of two attempts that end at the same time', async () => {
      const slow = await take();
      await makeDue();
      const second = await take();

      await sendDuring(
        dataSource,
        (other) => other.update(WebhookDeliveryEntity, key, { receiver: endpoint.id }),
        [() => record(slow, ANSWERED), () => record(second, ANSWERED)],
      );

      expect(await listAttempts()).toMatchObject([{ attempt: 1 }, { attempt: 2 }]);
    });

    it('does not let a late failure end the attempt after it', async () => {
      const slow = await take();
      await makeDue();
      await take();

      await record({ ...slow, isLast: true }, REFUSED);

      expect((await readDelivery(dataSource, key))?.nextAttemptAt).not.toBeNull();
      expect(await listAttempts()).toMatchObject([{ attempt: 1, ...REFUSED }]);
    });

    it.each([
      ['success', ANSWERED],
      ['failure', REFUSED],
    ])('does not count a %s from before the event was sent again', async (_, answer) => {
      const slow = await take();
      await closeDeliveries(dataSource.manager, [endpoint.id]);
      await openDeliveries(dataSource.manager, [{ ...key, receiver: endpoint.id }]);
      const resent = await readDelivery(dataSource, key);

      await record({ ...slow, isLast: true }, answer);

      expect(await readDelivery(dataSource, key)).toMatchObject({
        status: 'pending',
        nextAttemptAt: resent?.nextAttemptAt,
      });
    });

    it('keeps a delivery closed that failed while it was closed', async () => {
      const taken = await take();
      await closeDeliveries(dataSource.manager, [endpoint.id]);

      await record(taken, REFUSED);

      expect((await readDelivery(dataSource, key))?.status).toBe('failed');
    });

    it('keeps the last 50 attempts of an event that is sent again and again', async () => {
      const attemptLog = Array.from({ length: 50 }, (_, index) => attemptOf({ attempt: index + 1 }));
      await dataSource.manager.update(WebhookDeliveryEntity, key, {
        attempts: 50,
        attemptsBeforeResend: 50,
        attemptLog,
      });

      await record(await take(), ANSWERED);

      expect(await listAttempts()).toMatchObject([
        ...attemptLog.slice(1),
        { attempt: 51, ...ANSWERED },
      ]);
    });
  });

  describe('and the health of the endpoint', () => {
    const since = (ms: number): Date => new Date(Date.now() - ms);

    it('starts to count at the first failure', async () => {
      await setUp();
      await record(await take(), REFUSED);

      const { failingSince, status } = await reload();
      expect(status).toBe('active');
      expect(Date.now() - Number(failingSince)).toBeLessThan(10_000);
    });

    it.each([
      [50 * MINUTE_MS, 'active'],
      [65 * MINUTE_MS, 'failing'],
    ])('after %i ms of failures it is %s', async (ms, status) => {
      const failingSince = since(ms);
      await setUp({ failingSince });
      await record(await take('failing'), REFUSED);

      expect(await reload()).toMatchObject({ status, failingSince });
    });

    it('marks the endpoint as failing when a delivery is out of attempts, and keeps it on', async () => {
      await setUp({ status: 'active', failingSince: since(10 * MINUTE_MS) });
      await record({ ...(await take('failing')), isLast: true }, REFUSED);

      expect(await reload()).toMatchObject({ status: 'failing' });
    });

    it('marks a failing endpoint as active again after one 2xx answer', async () => {
      await setUp({ status: 'failing', failingSince: since(2 * DAY_MS) });
      await record(await take('failing'), ANSWERED);

      expect(await reload()).toMatchObject({ status: 'active', failingSince: null });
    });

    it('stays deleted when deleted while an in-flight webhook arrives', async () => {
      const deletedAt = new Date();
      await setUp({ status: 'failing', failingSince: since(2 * DAY_MS) });
      const taken = await take('failing');
      await dataSource.manager.update(WebhookEndpointEntity, { id: endpoint.id }, { deletedAt });

      await record(taken, ANSWERED);

      expect(await reload()).toMatchObject({ status: 'failing', deletedAt });
    });

    it('moves the URL of a payment to the failing lane, and back after a 2xx answer', async () => {
      const { digest } = await insertPayment(dataSource);
      await setUp({ merchantId: null, paymentDigest: digest });
      await record(await take('inline', 'hooks.example.com'), REFUSED);

      expect((await reload()).failingSince).not.toBeNull();

      await makeDue();
      await record(await take('failing', 'hooks.example.com'), ANSWERED);
      expect(await reload()).toMatchObject({ status: 'active', failingSince: null });
    });

    it('keeps an endpoint healthy when only the check on the chain has to wait', async () => {
      await setUp();
      const taken = await take();

      await recordVerificationDeferred(dataSource, taken, 'onchain_unavailable:rpc_behind', 42);

      expect(await reload()).toMatchObject({ status: 'active', failingSince: null });
      expect(await readDelivery(dataSource, key)).toMatchObject({
        status: 'retrying',
        attemptLog: [{ error: 'onchain_unavailable:rpc_behind', durationMs: 42 }],
      });
    });

    it('leaves alone what the merchant changed during the attempt', async () => {
      await setUp();
      const taken = await take();
      const change = { types: ['payment.confirmed'], pendingUrl: 'https://new.example.com/' };
      await dataSource.manager.update(WebhookEndpointEntity, { id: endpoint.id }, change);

      await record(taken, REFUSED);

      expect(await reload()).toMatchObject(change);
    });

    it('stays as it is once the endpoint is deleted', async () => {
      await setUp();
      const taken = await take();
      await dataSource.manager.update(
        WebhookEndpointEntity,
        { id: endpoint.id },
        { deletedAt: new Date() },
      );

      await record(taken, REFUSED);

      expect((await reload()).failingSince).toBeNull();
    });
  });

  it('does not hold up someone who is deleting the endpoint', async () => {
    await setUp();
    const taken = await take();

    const { recording } = await dataSource.transaction(async (deletion) => {
      await deletion.update(WebhookEndpointEntity, { id: endpoint.id }, { deletedAt: new Date() });
      const recording = record(taken, REFUSED);
      await waitForBlocked(dataSource, 1);
      await closeDeliveries(deletion, [endpoint.id]);
      return { recording };
    });
    await recording;

    expect((await readDelivery(dataSource, key))?.status).toBe('failed');
  });

  describe('of a ping', () => {
    const NEW_URL = 'https://new.example.com/';

    const ping = async (url: string): Promise<TakenDelivery> => {
      key = await openPing(dataSource.manager, endpoint, url);
      return take('pings', `ping:${endpoint.id}`);
    };

    it('activates a new endpoint', async () => {
      await setUp({ status: 'verifying' });
      await record(await ping(endpoint.url), ANSWERED);

      expect((await reload()).status).toBe('active');
      expect((await readDelivery(dataSource, key))?.status).toBe('delivered');
    });

    it('moves the endpoint to the URL that answered', async () => {
      await setUp({ pendingUrl: NEW_URL });
      await record(await ping(NEW_URL), ANSWERED);

      expect(await reload()).toMatchObject({ url: NEW_URL, pendingUrl: null });
    });

    it('brings a failing endpoint back and promotes pending types atomically', async () => {
      const failingSince = new Date(0);
      await setUp({
        status: 'failing',
        failingSince,
        pendingUrl: NEW_URL,
        pendingTypes: ['payment.confirmed'],
        pendingTypesSet: true,
      });
      await record(await ping(NEW_URL), ANSWERED);

      expect(await reload()).toMatchObject({
        url: NEW_URL,
        pendingUrl: null,
        types: ['payment.confirmed'],
        pendingTypes: null,
        pendingTypesSet: false,
        status: 'active',
        failingSince: null,
      });
    });

    it('clears pending types without changing live types when a ping fails', async () => {
      await setUp({
        types: ['payment.seen'],
        pendingUrl: NEW_URL,
        pendingTypes: ['payment.confirmed'],
        pendingTypesSet: true,
      });
      await record(await ping(NEW_URL), REFUSED);

      expect(await reload()).toMatchObject({
        url: endpoint.url,
        pendingUrl: null,
        types: ['payment.seen'],
        pendingTypes: null,
        pendingTypesSet: false,
      });
    });

    it.each([
      ['taken', ANSWERED],
      ['refused', REFUSED],
    ])('that is %s says nothing about a URL that the merchant set after it', async (_, attempt) => {
      await setUp({ pendingUrl: NEW_URL });
      const taken = await ping(NEW_URL);
      const newest = 'https://newest.example.com/';
      await dataSource.manager.update(
        WebhookEndpointEntity,
        { id: endpoint.id },
        { pendingUrl: newest },
      );

      await record(taken, attempt);

      expect(await reload()).toMatchObject({ url: endpoint.url, pendingUrl: newest });
    });

    it('to the URL in use leaves the new one waiting for its own', async () => {
      await setUp({ pendingUrl: NEW_URL });
      await record(await ping(endpoint.url), ANSWERED);

      expect(await reload()).toMatchObject({ url: endpoint.url, pendingUrl: NEW_URL });
    });

    it('drops a new URL that does not answer, and does not try it again', async () => {
      await setUp({ pendingUrl: NEW_URL });
      await record(await ping(NEW_URL), REFUSED);

      expect(await reload()).toMatchObject({
        url: endpoint.url,
        pendingUrl: null,
        status: 'active',
        failingSince: null,
      });
      expect((await readDelivery(dataSource, key))?.status).toBe('failed');
    });

    it('does not bring a deleted endpoint back', async () => {
      await setUp({ status: 'failing', failingSince: new Date(0) });
      const taken = await ping(endpoint.url);
      await dataSource.manager.update(
        WebhookEndpointEntity,
        { id: endpoint.id },
        { deletedAt: new Date() },
      );

      await record(taken, ANSWERED);

      expect((await reload()).status).toBe('failing');
    });
  });
});
