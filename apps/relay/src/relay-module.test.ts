import { RegistryProvider } from '@app/chain';
import {
  EventEntity,
  WebhookDeliveryEntity,
  WebhookEndpointEntity,
  createRedisClient,
  openPing,
  wakeRelay,
} from '@app/db';
import type { RelayModule } from '@app/relay';
import { LocalDevKeyBackend, SigningService } from '@app/signing';
import type { Redis } from 'ioredis';
import { IsNull, type DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../../../test/eventually.js';
import { insertPayment } from '../../../test/payments.js';
import { startRelay, type TestRelayOptions } from '../../../test/relay.js';
import { REDIS_URL, openEmptyDatabase } from '../../../test/stores.js';
import { UnreliableNetwork } from '../../../test/unreliable-network.js';
import { startWebhookReceiver, type WebhookReceiver } from '../../../test/webhook-receiver.js';
import {
  insertDelivery,
  insertEndpoint,
  insertEvent,
  insertMerchant,
  readDelivery,
} from '../../../test/webhooks.js';

const LOOKS_AGAIN_AFTER_MS = 10_000;

describe('RelayModule', () => {
  let dataSource: DataSource;
  let redis: Redis;
  let receiver: WebhookReceiver;
  let started: RelayModule[];
  let lines: string[];

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
    redis = createRedisClient(REDIS_URL);
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE events, webhook_endpoints CASCADE');
    await redis.flushdb();
    receiver = await startWebhookReceiver();
    [started, lines] = [[], []];
  });

  afterEach(async () => {
    await receiver.close();
    await Promise.all(started.map((module) => module.stop()));
  });

  afterAll(async () => {
    redis.disconnect();
    await dataSource.destroy();
  });

  const start = async (
    env: Readonly<Record<string, string>> = {},
    overrides: Partial<TestRelayOptions> = {},
  ): Promise<RelayModule> => {
    const module = await startRelay({
      dataSource,
      redis,
      env: { RELAY_POLL_MS: String(LOOKS_AGAIN_AFTER_MS), ...env },
      onLog: (line) => lines.push(line),
      ...overrides,
    });
    started.push(module);
    return module;
  };

  const startReady = async (...args: Parameters<typeof start>): Promise<RelayModule> => {
    const module = await start(...args);
    await eventually(() => {
      expect(module.isReady()).toBe(true);
    });
    return module;
  };

  const addEndpoint = (
    change: Partial<WebhookEndpointEntity> = {},
  ): Promise<WebhookEndpointEntity> => insertEndpoint(dataSource, { url: receiver.url, ...change });

  const announce = async (
    { merchantId }: Pick<WebhookEndpointEntity, 'merchantId'>,
    count = 1,
  ): Promise<EventEntity[]> => {
    const events: EventEntity[] = [];
    for (let i = 0; i < count; i += 1) events.push(await insertEvent(dataSource, { merchantId }));
    await wakeRelay(dataSource.manager);
    return events;
  };

  const listReceivedIds = (from = receiver): unknown[] =>
    from.received.map(({ headers }) => headers['webhook-id']);

  /** Without a longer limit, only what the relay was told about can come in time. */
  const waitForWebhooks = async (
    count: number,
    timeout = LOOKS_AGAIN_AFTER_MS / 2,
  ): Promise<void> => {
    await eventually(() => {
      expect(receiver.received).toHaveLength(count);
    }, { timeout });
  };

  describe('sending', () => {
    it('sends an event as soon as it is announced', async () => {
      const endpoint = await addEndpoint();
      await startReady();

      const [event] = await announce(endpoint);
      await waitForWebhooks(1);

      expect(listReceivedIds()).toEqual([event?.id]);
    });

    it('sends what has waited since before it started', async () => {
      const events = await announce(await addEndpoint(), 3);

      await start();
      await waitForWebhooks(3);

      expect(listReceivedIds().toSorted()).toEqual(events.map(({ id }) => id).toSorted());
    });

    it('hands out all that has waited, however much that is', async () => {
      const { seq } = await insertEvent(dataSource, {});
      await dataSource.query(
        `INSERT INTO events (id, type, livemode, data, dedupe_key)
         SELECT 'evt_' || n, type, livemode, data, 'evt_' || n
         FROM events, generate_series(1, 1000) AS n WHERE seq = $1`,
        [seq],
      );

      await start();

      await eventually(async () => {
        expect(await dataSource.manager.countBy(EventEntity, { fannedOutAt: IsNull() })).toBe(0);
      });
    });

    it('sends pings, which come without a new event', async () => {
      const endpoint = await addEndpoint();
      await startReady();

      const ping = await openPing(dataSource.manager, endpoint, endpoint.url);
      await waitForWebhooks(1);

      expect(listReceivedIds()).toEqual([ping.eventId]);
    });

    it('goes on at once when a receiver has more than it gets at the same time', async () => {
      const endpoint = await insertEndpoint(dataSource, { url: receiver.url });
      await startReady();

      await Promise.all(
        Array.from({ length: 10 }, () =>
          insertEvent(dataSource, { merchantId: endpoint.merchantId }),
        ),
      );
      await wakeRelay(dataSource.manager);

      await eventually(() => {
        expect(receiver.received).toHaveLength(10);
      });
    });

    it('sends at once what a pass of the sweeper brings, at the live pace', async () => {
      const merchantIds: (string | null)[] = [];
      for (let i = 0; i < 40; i += 1) merchantIds.push((await addEndpoint()).merchantId);
      await startReady({ RELAY_SIGNATURES_PER_SECOND: '30' });

      await Promise.all(merchantIds.map((merchantId) => insertEvent(dataSource, { merchantId })));
      await wakeRelay(dataSource.manager);
      await waitForWebhooks(40);

      const times = receiver.received.map(({ receivedAt }) => receivedAt);
      expect(Math.max(...times) - Math.min(...times)).toBeLessThan(900);
    });

    it('sends an event again when that is due', async () => {
      receiver.answerWith(500);
      await startReady({ RELAY_POLL_MS: '100' });
      await announce(await addEndpoint());
      await waitForWebhooks(1);
      receiver.answerWith(204);

      await eventually(async () => {
        await dataSource.query(
          `UPDATE webhook_deliveries SET next_attempt_at = now() WHERE status = 'retrying'`,
        );
        expect(receiver.received).toHaveLength(2);
      });

      await eventually(async () => {
        expect(await dataSource.manager.find(WebhookDeliveryEntity)).toMatchObject([
          { status: 'delivered', attemptLog: [{ statusCode: 500 }, { statusCode: 204 }] },
        ]);
      });
    });

    it('sends each event once with two relays', async () => {
      await Promise.all([startReady(), startReady()]);
      const events = await announce(await addEndpoint(), 100);

      await waitForWebhooks(100, 10_000);
      await Promise.all(started.map((module) => module.stop()));

      expect(listReceivedIds().toSorted()).toEqual(events.map(({ id }) => id).toSorted());
    });

    it('goes at half its pace while two keys sign every webhook', async () => {
      const endpoint = await addEndpoint();
      await startReady({
        LOCAL_WEBHOOK_PRIVATE_KEYS: `0x${'07'.repeat(32)},0x${'08'.repeat(32)}`,
        RELAY_SIGNATURES_PER_SECOND: '2',
      });

      await announce(endpoint, 7);
      await waitForWebhooks(7, 15_000);

      const times = receiver.received.map(({ receivedAt }) => receivedAt);
      expect(Math.max(...times) - Math.min(...times)).toBeGreaterThan(9_000);
    });

    it('serves others while some receivers never answer', async () => {
      const silent = await startWebhookReceiver();
      silent.answerWith(null);
      const merchantId = await insertMerchant(dataSource);
      for (let i = 0; i < 10; i += 1) await addEndpoint({ merchantId, url: silent.url });
      await startReady();
      await announce({ merchantId }, 10);
      await eventually(() => {
        expect(silent.received.length).toBeGreaterThanOrEqual(8);
      });

      await announce(await addEndpoint());
      await waitForWebhooks(1);

      await silent.close();
    });
  });

  describe('trouble', () => {
    it('sends what waited while Valkey was down', async () => {
      const { network, url } = await UnreliableNetwork.before(REDIS_URL);
      const unreliable = createRedisClient(url).on('error', () => {});
      await unreliable.ping();
      const endpoint = await addEndpoint();
      await startReady({ RELAY_POLL_MS: '100' }, { redis: unreliable });

      network.goDown();
      await announce(endpoint, 5);
      await eventually(() => {
        expect(lines.join('\n')).toContain('"pass":"dispatch"');
      });
      expect(receiver.received).toEqual([]);
      network.comeUp();
      await waitForWebhooks(5, 15_000);

      await Promise.all(started.map((module) => module.stop()));
      unreliable.disconnect();
      await network.close();
    });

    it('loses nothing when Valkey is emptied', async () => {
      const endpoint = await addEndpoint();
      await startReady({ RELAY_POLL_MS: '100', RELAY_SIGNATURES_PER_SECOND: '50' });
      const events = await announce(endpoint, 60);
      await eventually(() => {
        expect(receiver.received).not.toEqual([]);
      });

      await redis.flushdb();
      await waitForWebhooks(60, 15_000);

      expect(listReceivedIds().toSorted()).toEqual(events.map(({ id }) => id).toSorted());
    });

    it('starts although the database does not answer yet, and goes on once it does', async () => {
      const endpoint = await addEndpoint();
      const blocker = dataSource.createQueryRunner();
      await blocker.startTransaction();
      await blocker.query('LOCK TABLE events IN ACCESS EXCLUSIVE MODE');

      const module = await start();
      expect(module.isReady()).toBe(false);
      await blocker.commitTransaction();
      await blocker.release();
      await announce(endpoint);

      await waitForWebhooks(1);
      expect(module.isReady()).toBe(true);
    });

    it('says when webhooks cannot be signed, and keeps them', async () => {
      const [event] = await announce(await addEndpoint());
      const signing = new SigningService({
        backend: new LocalDevKeyBackend({ secp256k1Keys: {}, nodeEnv: 'test' }),
        registry: new RegistryProvider().client,
        webhookKeyIds: ['gone'],
      });

      await start({}, { signing });

      await eventually(() => {
        expect(lines.join('\n')).toMatch(/webhook_turn_failed.*"cause".*gone/);
      });
      const [endpoint] = await dataSource.manager.find(WebhookEndpointEntity);
      const key = { eventSeq: event?.seq ?? '', endpointId: endpoint?.id ?? '' };
      expect(await readDelivery(dataSource, key)).toMatchObject({ status: 'pending', attempts: 0 });
    });
  });

  describe('live updates', () => {
    it('go to the open pages of a payment, and hold up no webhook when nobody takes them', async () => {
      const realtime = await startWebhookReceiver();
      realtime.answerWith(null);
      await startReady({ REALTIME_PUSH_URL: `${new URL(realtime.url).origin}/` });
      const { digest } = await insertPayment(dataSource);
      await insertEvent(dataSource, { digest, type: 'payment.state_changed' });
      await wakeRelay(dataSource.manager);
      await eventually(() => {
        expect(realtime.received.map(({ path }) => path)).toEqual([
          expect.stringMatching(/^\/internal\/publish\/zkpay1/),
        ]);
      });

      await announce(await addEndpoint());

      await waitForWebhooks(1, 2_000);
      await realtime.close();
    });
  });

  describe('readiness', () => {
    it('is ready once it has looked for work', async () => {
      const module = await start();
      expect(module.isReady()).toBe(false);

      await eventually(() => {
        expect(module.isReady()).toBe(true);
      });
    });

    it('is never ready without a key, as nothing would be sent', async () => {
      const module = await start({ LOCAL_WEBHOOK_PRIVATE_KEYS: '' });

      expect(module.isReady()).toBe(false);
      expect(lines.join('\n')).toContain('relay_without_key');
    });
  });

  describe('stopping', () => {
    const measureStop = async (module: RelayModule): Promise<number> => {
      const startedAt = performance.now();
      await module.stop();
      return performance.now() - startedAt;
    };

    it('leaves no connection open', async () => {
      const module = await startReady();
      await announce(await addEndpoint());
      await waitForWebhooks(1);

      await module.stop();

      await eventually(() => {
        expect(receiver.connections.every(({ destroyed }) => destroyed)).toBe(true);
      });
    });

    it('ends in time, and has what was cut off sent again at once', async () => {
      receiver.answerWith(null);
      const endpoint = await addEndpoint();
      const event = await insertEvent(dataSource, { merchantId: endpoint.merchantId });
      const key = await insertDelivery(dataSource, event, endpoint);
      const module = await start();
      await waitForWebhooks(1);

      const tookMs = await measureStop(module);

      expect(tookMs).toBeLessThan(7_500);
      const delivery = await readDelivery(dataSource, key);
      expect(delivery).toMatchObject({ status: 'pending', attempts: 0 });
      expect(Number(delivery?.nextAttemptAt)).toBeLessThanOrEqual(Date.now());
    });

    it('ends in time while nobody takes the live updates of many payments', async () => {
      const realtime = await startWebhookReceiver();
      realtime.answerWith(null);
      const payments = Array.from({ length: 100 }, () => insertPayment(dataSource));
      for (const { digest } of await Promise.all(payments)) await insertEvent(dataSource, { digest });
      const module = await start({ REALTIME_PUSH_URL: realtime.url });
      await eventually(() => {
        expect(realtime.received).not.toEqual([]);
      });

      const tookMs = await measureStop(module);

      expect(tookMs).toBeLessThan(7_500);
      await realtime.close();
    });
  });
});
