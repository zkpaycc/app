import { PaymentEntity, type EventEntity } from '@app/db';
import type { StructuredLogger } from '@app/domain';
import { encodeId } from '@zkpay/core';
import type { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../../test/eventually.js';
import { insertPayment } from '../../../../test/payments.js';
import { openEmptyDatabase } from '../../../../test/stores.js';
import { startWebhookReceiver, type WebhookReceiver } from '../../../../test/webhook-receiver.js';
import { insertEvent } from '../../../../test/webhooks.js';
import { LiveUpdates } from './live-updates.js';

describe('LiveUpdates', () => {
  let dataSource: DataSource;
  let realtime: WebhookReceiver;
  let updates: LiveUpdates;
  let payment: PaymentEntity;
  const warn = vi.fn();

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    warn.mockReset();
    realtime = await startWebhookReceiver();
    updates = open();
    payment = await insertPayment(dataSource);
  });

  afterEach(async () => {
    await realtime.close();
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const open = (getToken?: () => Promise<string>): LiveUpdates =>
    new LiveUpdates({
      dataSource,
      baseUrl: new URL(realtime.url).origin,
      payOrigin: 'https://pay.zkpay.cc',
      getToken,
      logger: { warn } as unknown as StructuredLogger,
    });

  const change = (of = payment, type = 'payment.state_changed'): Promise<EventEntity> =>
    insertEvent(dataSource, { digest: of.digest, type });

  const listFrames = (): Record<string, unknown>[] =>
    realtime.received.map(({ body }) => JSON.parse(body.toString()) as Record<string, unknown>);

  it('tell a page how its payment stands now, once for all that happened', async () => {
    updates.add([await change(), await change(payment, 'payment.confirmed')]);
    const newest = await change();
    updates.add([newest]);
    await dataSource.manager.update(PaymentEntity, { digest: payment.digest }, { stateVersion: 7 });

    await updates.send();

    const id = encodeId(payment.idBytes);
    expect(realtime.received.map(({ path }) => path)).toEqual([`/internal/publish/${id}`]);
    expect(realtime.received[0]?.headers.authorization).toBeUndefined();
    expect(listFrames()).toEqual([
      {
        version: 2,
        id: newest.id,
        type: 'payment.updated',
        payment: expect.objectContaining({
          id,
          checkout_url: `https://pay.zkpay.cc/p/${id}`,
          sequence: 7,
          transfers: [],
        }) as unknown,
      },
    ]);
  });

  it('are sent only once', async () => {
    updates.add([await change()]);

    await updates.send();
    await updates.send();

    expect(realtime.received).toHaveLength(1);
  });

  it('leave out events that are not about a payment', async () => {
    updates.add([await insertEvent(dataSource, {})]);

    await updates.send();

    expect(realtime.received).toEqual([]);
  });

  it('come with a login where one is needed', async () => {
    updates = open(() => Promise.resolve('a-token'));
    updates.add([await change()]);

    await updates.send();

    expect(realtime.received[0]?.headers.authorization).toBe('Bearer a-token');
  });

  it('are sent again after a failure, but not for ever', async () => {
    realtime.answerWith(500);
    updates.add([await change()]);

    for (let i = 0; i < 8; i += 1) await updates.send();

    expect(realtime.received).toHaveLength(5);
    expect(warn).toHaveBeenCalledTimes(5);
    expect(warn).toHaveBeenLastCalledWith('live_updates_failed', {
      failed: 1,
      sent: 0,
      error: expect.any(Error) as unknown,
    });
  });

  it('do not lose what happens while they are sent', async () => {
    updates.add([await change()]);
    const newer = await change();

    const sending = updates.send();
    updates.add([newer]);
    await sending;
    await updates.send();

    expect(listFrames().map(({ id }) => id)).toEqual([expect.any(String), newer.id]);
  });

  it('go out side by side, and wait for no answer for long', async () => {
    realtime.answerWith(null);
    updates.add([await change(), await change(await insertPayment(dataSource))]);
    const startedAt = performance.now();
    const sending = updates.send();
    await eventually(() => {
      expect(realtime.received).toHaveLength(2);
    });

    await sending;

    expect(performance.now() - startedAt).toBeLessThan(4_000);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'live_updates_failed',
      expect.objectContaining({ failed: 2, sent: 0 }),
    );
  });

  it('end when they are cut off', async () => {
    realtime.answerWith(null);
    updates.add([await change()]);
    const sending = updates.send();
    await eventually(() => {
      expect(realtime.received).toHaveLength(1);
    });
    const startedAt = performance.now();

    updates.cutOff();
    await sending;

    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it('forget the oldest when too many wait', async () => {
    const events = Array.from({ length: 1_001 }, (_, i) => ({
      seq: String(i),
      id: `evt_${String(i)}`,
      type: 'payment.state_changed',
      digest: Buffer.from(i.toString(16).padStart(64, '0'), 'hex'),
    }));
    const [oldest] = events;
    if (oldest === undefined) throw new Error('no event');
    updates.add([{ ...oldest, digest: payment.digest }, ...events.slice(1)]);

    await updates.send();

    expect(realtime.received).toEqual([]);
    expect(warn).toHaveBeenCalledExactlyOnceWith('live_updates_dropped', { dropped: 1 });
  });
});
