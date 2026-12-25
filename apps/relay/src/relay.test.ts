import { createServer, type Server } from 'node:http';
import { RegistryProvider } from '@app/chain';
import {
  EventEntity,
  MerchantEntity,
  PaymentEntity,
  WebhookDeliveryEntity,
  WebhookEndpointEntity,
  createAppDataSource,
  getCachedPayerProjection,
} from '@app/db';
import {
  createLogger,
  generateEventId,
  MAX_WEBHOOK_BODY_BYTES,
} from '@app/domain';
import { LocalDevKeyBackend, SigningService, WEBHOOK_DOMAIN, WEBHOOK_TYPES } from '@app/signing';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { keccak256, recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DELIVERY_WINDOW_MS,
  computeNextAttempt,
} from './backoff.js';
import { HostRateLimiter } from './host-limiter.js';
import { createGcpMetadataOidcProvider } from './oidc-token.js';
import { RelayEngine } from './relay-engine.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const ANVIL_KEY_0 =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const ANVIL_ADDR_0: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

interface ReceivedWebhook {
  readonly rawBody: Buffer;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

async function startLocalReceiver(
  handler: (req: ReceivedWebhook, respond: (status: number) => void) => void,
): Promise<{ readonly server: Server; readonly url: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      chunks.push(c);
    });
    req.on('end', () => {
      handler({ rawBody: Buffer.concat(chunks), headers: req.headers }, (status) => {
        res.statusCode = status;
        res.end();
      });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  return {
    server,
    url: `http://127.0.0.1:${String(port)}/hook`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

describe('apps/relay on BullMQ 6 (WH-02, WH-03, WH-05, D-167, D-173)', () => {
  let dataSource: DataSource;
  let redis: Redis;
  let registry: RegistryProvider;
  let signingService: SigningService;

  beforeAll(async () => {
    dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations();
    await dataSource.query(`
      TRUNCATE TABLE
        webhook_deliveries, events, webhook_endpoints,
        operator_txs, transfers, payments,
        destinations, api_keys, merchant_wallets, merchant_actions, merchants
      RESTART IDENTITY CASCADE
    `);

    redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
    await redis.flushdb();

    registry = new RegistryProvider({ nodeEnv: 'test' });
    const backend = new LocalDevKeyBackend({
      secp256k1Keys: { 'wh-0': ANVIL_KEY_0 },
      nodeEnv: 'test',
    });
    signingService = new SigningService({
      backend,
      registry: registry.client,
      webhookKeyIds: ['wh-0'],
    });
  });

  afterAll(async () => {
    const tasks: Array<Promise<unknown>> = [redis.quit()];
    if (dataSource.isInitialized) tasks.push(dataSource.destroy());
    await Promise.allSettled(tasks);
  });

  async function savePayment(digest: Buffer, merchantId: string | null): Promise<void> {
    await dataSource.getRepository(PaymentEntity).save({
      digest,
      idBytes: Buffer.concat([Buffer.from('relay-test-'), digest]),
      format: 2,
      family: 'eip155',
      scheme: 1,
      networkRef: Buffer.from([0x21, 0x05]),
      network: 'eip155:8453',
      anchor: Buffer.alloc(20, 0x22),
      destination: Buffer.alloc(20, 0x33),
      destinationCaip10: 'eip155:8453:0x3333333333333333333333333333333333333333',
      nonce: Buffer.alloc(16, 0x44),
      terms: Buffer.alloc(0),
      asset: 'eip155:8453/slip44:60',
      amount: '100000000000000000',
      quoteExpiry: null,
      depositBytes: Buffer.alloc(20, 0x11),
      depositAddress: '0x1111111111111111111111111111111111111111',
      watchAddress: '0x1111111111111111111111111111111111111111',
      ref: '23456789AB',
      kind: 'single',
      livemode: true,
      merchantId,
      registeredVia: 'api_key',
      registrantIpHash: Buffer.alloc(32, 1),
      toleranceBps: 0,
      sweepThreshold: '1000000000000000',
      metadata: {},
      referenceId: null,
      redirectUrl: null,
    });
  }

  it('WH-02: backoff follows 30s * 2^(n-1) capped at 6h and exhausts past 72h window', () => {
    const start = new Date('2026-12-20T00:00:00Z');
    const a1 = computeNextAttempt({
      attemptsInWindow: 1,
      windowStartedAt: start,
      now: start,
      randomFn: () => 0.5,
    });
    expect(a1.exhausted).toBe(false);
    if (!a1.exhausted) expect(a1.delayMs).toBe(30_000);

    const a12 = computeNextAttempt({
      attemptsInWindow: 12,
      windowStartedAt: start,
      now: start,
      randomFn: () => 0.5,
    });
    expect(a12.exhausted).toBe(false);
    if (!a12.exhausted) expect(a12.delayMs).toBe(6 * 60 * 60 * 1000);

    const nearEnd = new Date(start.getTime() + DELIVERY_WINDOW_MS - 1_000);
    const exhausted = computeNextAttempt({
      attemptsInWindow: 1,
      windowStartedAt: start,
      now: nearEnd,
      randomFn: () => 0.5,
    });
    expect(exhausted.exhausted).toBe(true);
  });

  it('WH-02 & D-173: Redis Lua per-host token bucket caps burst at 20 and falls back cleanly without Redis', async () => {
    const fixedNow = Date.now();
    const redisLimiter = new HostRateLimiter({
      redis,
      ratePerSec: 10,
      burst: 20,
      nowMsFn: () => fixedNow,
    });
    let allowed = 0;
    for (let i = 0; i < 25; i += 1) {
      if (await redisLimiter.tryConsume('merchant.example.com')) {
        allowed += 1;
      }
    }
    expect(allowed).toBe(20);

    const fallbackLimiter = new HostRateLimiter({
      ratePerSec: 10,
      burst: 3,
      nowMsFn: () => fixedNow,
    });
    expect(await fallbackLimiter.tryConsume('fallback.example')).toBe(true);
    expect(await fallbackLimiter.tryConsume('fallback.example')).toBe(true);
    expect(await fallbackLimiter.tryConsume('fallback.example')).toBe(true);
    expect(await fallbackLimiter.tryConsume('fallback.example')).toBe(false);
  });

  it('WH-02/03/05: delivers EIP-712 signed webhook.ping via BullMQ 6, promotes verifying -> active, updates Redis projection cache & pushes Cloudflare DO realtime frame', async () => {
    const received: ReceivedWebhook[] = [];
    const receiver = await startLocalReceiver((req, respond) => {
      received.push(req);
      respond(204);
    });

    const realtimePushes: Array<{ url: string; auth: string | null; body: unknown }> = [];
    const fakeRealtimeFetch: typeof fetch = (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      realtimePushes.push({
        url: typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        auth: headers['authorization'] ?? null,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      });
      return Promise.resolve(new Response(JSON.stringify({ delivered: 1 }), { status: 200 }));
    };

    try {
      const merchant = await dataSource.getRepository(MerchantEntity).save({
        displayName: 'Relay Test Co',
        status: 'active',
      });
      const ep = await dataSource.getRepository(WebhookEndpointEntity).save({
        merchantId: merchant.id,
        paymentDigest: null,
        url: receiver.url,
        envelopeVersion: 2,
        status: 'verifying',
        types: null,
      });

      const pingEventId = generateEventId();
      await dataSource.query(
        `
        INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
        VALUES ($1, 'webhook.ping', NULL, $2, $3::jsonb, $4)
        `,
        [
          pingEventId,
          merchant.id,
          JSON.stringify({ merchant_id: merchant.id, endpoint_id: ep.id }),
          `webhook.ping:${pingEventId}`,
        ],
      );

      // Insert internal `payment.state_changed` event -> updates Redis projection cache & pushes realtime DO, ZERO webhook deliveries
      const fakeDigest = Buffer.alloc(32, 0x77);
      const fakeDigestHex = fakeDigest.toString('hex');
      const fakePaymentId = 'zkpay1qrelaytest00000000000000000000000000000000000000000000000000';
      await savePayment(fakeDigest, merchant.id);
      const stateEvId = generateEventId();
      await dataSource.query(
        `
        INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
        VALUES ($1, 'payment.state_changed', $2, $3, $4::jsonb, $5)
        `,
        [
          stateEvId,
          fakeDigest,
          merchant.id,
          JSON.stringify({
            state_version: 3,
            payment: { id: fakePaymentId, digest: fakeDigestHex, status: 'paid' },
          }),
          `state:${stateEvId}`,
        ],
      );

      const engine = new RelayEngine({
        dataSource,
        redis,
        redisUrl: REDIS_URL,
        queueName: `zkpay-wh-test-${String(Date.now())}`,
        realtimePushUrl: 'https://realtime.zkpay.test',
        realtimeAuthTokenProvider: () => Promise.resolve('oidc.test.jwt'),
        realtimeFetchFn: fakeRealtimeFetch,
        signingService,
        allowHttpLocalhost: true,
        nodeEnv: 'test',
      });

      await engine.start();
      try {
        const deadline = Date.now() + 5_000;
        while (received.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 40));
        }
      } finally {
        await engine.shutdown();
      }

      // 1. Verify EIP-712 webhook delivery & cryptographic signature recovery over exact raw body bytes
      expect(received).toHaveLength(1);
      const first = received[0];
      expect(first).toBeDefined();
      if (first !== undefined) {
        expect(first.headers['webhook-id']).toBe(pingEventId);
        const tsHeader = String(first.headers['webhook-timestamp']);
        const sigHeader = String(first.headers['webhook-signature']);
        const [scheme, keyId, sigHex] = sigHeader.split(',');
        expect(scheme).toBe('eip712v1');
        expect(keyId).toBe(ANVIL_ADDR_0);
        const recovered = await recoverTypedDataAddress({
          domain: WEBHOOK_DOMAIN,
          types: WEBHOOK_TYPES,
          primaryType: 'Webhook',
          message: {
            id: pingEventId,
            timestamp: BigInt(tsHeader),
            bodyHash: keccak256(first.rawBody),
          },
          signature: sigHex as Hex,
        });
        expect(recovered).toBe(ANVIL_ADDR_0);
      }

      // 2. Endpoint promoted to `active` & Redis ping result published
      const refreshedEp = await dataSource
        .getRepository(WebhookEndpointEntity)
        .findOneByOrFail({ id: ep.id });
      expect(refreshedEp.status).toBe('active');

      const pingOutcome = await redis.get(`webhook:ping:${pingEventId}`);
      expect(pingOutcome).not.toBeNull();
      expect(JSON.parse(pingOutcome ?? '{}')).toMatchObject({ ok: true, status_code: 204 });

      const cachedProj = await getCachedPayerProjection(redis, fakeDigestHex);
      expect(cachedProj?.stateVersion).toBe(3);
      expect(realtimePushes).toHaveLength(1);
      expect(realtimePushes[0]?.url).toBe(`https://realtime.zkpay.test/internal/publish/${fakePaymentId}`);
      expect(realtimePushes[0]?.auth).toBe('Bearer oidc.test.jwt');

      const stateEv = await dataSource
        .getRepository(EventEntity)
        .findOneByOrFail({ id: stateEvId });
      const stateDeliveries = await dataSource
        .getRepository(WebhookDeliveryEntity)
        .findBy({ eventSeq: stateEv.seq });
      expect(stateDeliveries).toHaveLength(0);
    } finally {
      await receiver.close();
    }
  });

  it('WH-02: marks body_too_large failed without retry, transitions health failing (24h) -> disabled (7d), and records webhook_deliveries audit rows', async () => {
    const receiver = await startLocalReceiver((_req, respond) => {
      respond(500);
    });

    try {
      const merchant = await dataSource.getRepository(MerchantEntity).save({
        displayName: 'Health Co',
        status: 'active',
      });
      const ep = await dataSource.getRepository(WebhookEndpointEntity).save({
        merchantId: merchant.id,
        paymentDigest: null,
        url: receiver.url,
        envelopeVersion: 2,
        status: 'active',
        failingSince: new Date(Date.now() - 25 * 60 * 60 * 1000), // already failing 25h
      });

      const ev1 = generateEventId();
      await dataSource.query(
        `
        INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
        VALUES ($1, 'destination.changed', NULL, $2, $3::jsonb, $4)
        `,
        [
          ev1,
          merchant.id,
          JSON.stringify({
            merchant_id: merchant.id,
            change: {
              id: '00000000-0000-0000-0000-000000000001',
              action: 'add',
              family: 'eip155',
              old: null,
              new: 'eip155:8453:0x1111111111111111111111111111111111111111',
              signed_by: 'eip155:8453:0x2222222222222222222222222222222222222222',
              applied_at: '2026-12-20T00:00:00Z',
            },
          }),
          `dest:${ev1}`,
        ],
      );

      const bigEv = generateEventId();
      await dataSource.query(
        `
        INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
        VALUES ($1, 'destination.changed', NULL, $2, $3::jsonb, $4)
        `,
        [
          bigEv,
          merchant.id,
          JSON.stringify({
            merchant_id: merchant.id,
            change: {
              id: '00000000-0000-0000-0000-000000000002',
              action: 'add',
              family: 'eip155',
              old: null,
              new: 'x'.repeat(MAX_WEBHOOK_BODY_BYTES + 100),
              signed_by: 'eip155:8453:0x2222222222222222222222222222222222222222',
              applied_at: '2026-12-20T00:00:00Z',
            },
          }),
          `dest:${bigEv}`,
        ],
      );

      const engine = new RelayEngine({
        dataSource,
        redis,
        signingService,
        allowHttpLocalhost: true,
        nodeEnv: 'test',
      });

      const { queuedJobs } = await engine.fanOutEvents();
      expect(queuedJobs).toHaveLength(2);

      // Process both jobs deterministically
      for (const jobData of queuedJobs) {
        await engine.processWebhookJob(jobData, 1);
      }

      const epAfter25h = await dataSource
        .getRepository(WebhookEndpointEntity)
        .findOneByOrFail({ id: ep.id });
      expect(epAfter25h.status).toBe('failing');
      expect(epAfter25h.disabledAt).toBeNull();

      const bigEvRow = await dataSource.getRepository(EventEntity).findOneByOrFail({ id: bigEv });
      const bigDel = await dataSource
        .getRepository(WebhookDeliveryEntity)
        .findOneByOrFail({ eventSeq: bigEvRow.seq, endpointId: ep.id });
      expect(bigDel.status).toBe('failed');
      expect(bigDel.error).toBe('body_too_large');

      // Push failingSince past 7 days -> disables endpoint
      await dataSource.query(
        `UPDATE webhook_endpoints SET failing_since = now() - interval '8 days' WHERE id = $1`,
        [ep.id],
      );
      const retryJob = queuedJobs.find((j) => j.eventId === ev1);
      expect(retryJob).toBeDefined();
      if (retryJob !== undefined) {
        await engine.processWebhookJob(retryJob, 2);
      }

      const epAfter8d = await dataSource
        .getRepository(WebhookEndpointEntity)
        .findOneByOrFail({ id: ep.id });
      expect(epAfter8d.status).toBe('disabled');
      expect(epAfter8d.disabledAt).toBeInstanceOf(Date);

      if (retryJob !== undefined) {
        const skipped = await engine.processWebhookJob(retryJob, 3);
        expect(skipped.outcome).toBe('skipped');
      }
    } finally {
      await receiver.close();
    }
  });

  it.each([
    { answer: 204, before: 'failing', after: 'active' },
    { answer: 204, before: 'disabled', after: 'active' },
    { answer: 500, before: 'disabled', after: 'disabled' },
  ])('leaves a $before endpoint $after when its ping is answered $answer', async ({ answer, before, after }) => {
    const receiver = await startLocalReceiver((_req, respond) => {
      respond(answer);
    });
    const merchant = await dataSource.getRepository(MerchantEntity).save({
      displayName: 'Ping',
      status: 'active',
    });
    const stoppedAt = new Date('2026-01-01T00:00:00Z');
    const endpoints = dataSource.getRepository(WebhookEndpointEntity);
    const { id } = await endpoints.save({
      merchantId: merchant.id,
      url: receiver.url,
      envelopeVersion: 2,
      status: before,
      failingSince: stoppedAt,
      disabledAt: before === 'disabled' ? stoppedAt : null,
    });
    const eventId = generateEventId();
    await dataSource.query(
      `INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
       VALUES ($1, 'webhook.ping', NULL, $2, $3::jsonb, $1)`,
      [eventId, merchant.id, JSON.stringify({ merchant_id: merchant.id, endpoint_id: id })],
    );
    const engine = new RelayEngine({
      dataSource,
      redis,
      signingService,
      allowHttpLocalhost: true,
      nodeEnv: 'test',
    });
    try {
      const { queuedJobs } = await engine.fanOutEvents();
      expect(queuedJobs).toHaveLength(1);
      for (const job of queuedJobs) await engine.processWebhookJob(job, 1);
    } finally {
      await receiver.close();
    }

    const pinged = await endpoints.findOneByOrFail({ id });
    expect(pinged.status).toBe(after);
    expect(pinged.disabledAt).toEqual(after === 'active' ? null : stoppedAt);
  });

  it('has started while its first fan-out is still running', async () => {
    const release = Promise.withResolvers<number>();
    const transaction = vi.spyOn(dataSource, 'transaction').mockReturnValue(release.promise);
    const engine = new RelayEngine({ dataSource, redis, signingService });
    try {
      await engine.start();
      expect(transaction).toHaveBeenCalledOnce();
    } finally {
      release.resolve(0);
      await engine.shutdown();
      transaction.mockRestore();
    }
  });

  it('logs a failed projection cache write and still fans the event out', async () => {
    const lines: string[] = [];
    const digest = Buffer.alloc(32, 0x5a);
    const pushed: string[] = [];
    const eventId = generateEventId();
    await savePayment(digest, null);
    await dataSource.query(
      `INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
       VALUES ($1, 'payment.state_changed', $2, NULL, $3::jsonb, $1)`,
      [eventId, digest, JSON.stringify({ state_version: 1, payment: { id: 'pay_cache_down' } })],
    );
    const engine = new RelayEngine({
      dataSource,
      redis,
      signingService,
      realtimePushUrl: 'https://realtime.zkpay.test',
      realtimeFetchFn: (url) => {
        pushed.push(url instanceof Request ? url.url : url.toString());
        return Promise.resolve(new Response(null, { status: 202 }));
      },
      logger: createLogger('relay', { sink: (line) => lines.push(line) }),
    });
    const set = vi.spyOn(redis, 'set').mockRejectedValue(new Error('redis down'));
    try {
      expect((await engine.fanOutEvents()).eventsCount).toBe(1);
    } finally {
      set.mockRestore();
    }

    expect(lines.join('\n')).toContain('redis down');
    expect(pushed).toEqual(['https://realtime.zkpay.test/internal/publish/pay_cache_down']);
  });

  it('fans an event out as soon as it is announced', async () => {
    const transaction = vi.spyOn(dataSource, 'transaction');
    const engine = new RelayEngine({
      dataSource,
      redis,
      signingService,
      databaseUrlForListen: DATABASE_URL,
      pollIntervalMs: 60_000,
    });
    try {
      await engine.start();
      await Promise.all(transaction.mock.results.map(({ value }) => value as Promise<unknown>));
      const eventId = generateEventId();
      await dataSource.query(
        `INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
         VALUES ($1, 'payment.state_changed', NULL, NULL, '{}'::jsonb, $1)`,
        [eventId],
      );

      await dataSource.query(`SELECT pg_notify('zkpay_events', '')`);

      await vi.waitFor(async () => {
        const event = await dataSource.getRepository(EventEntity).findOneByOrFail({ id: eventId });
        expect(event.fannedOutAt).not.toBeNull();
      }, { timeout: 10_000 });
    } finally {
      transaction.mockRestore();
      await engine.shutdown();
    }
  });

  it('logs a background fan-out that fails instead of crashing the process, and fans out again', async () => {
    const lines: string[] = [];
    const engine = new RelayEngine({
      dataSource,
      redis,
      signingService,
      pollIntervalMs: 20,
      logger: createLogger('relay', { sink: (line) => lines.push(line) }),
    });
    await engine.start();
    const transaction = vi
      .spyOn(dataSource, 'transaction')
      .mockRejectedValueOnce(new Error('postgres restarting'));
    try {
      await vi.waitFor(() => {
        expect(transaction.mock.calls.length).toBeGreaterThan(1);
      });
      expect(lines.join('\n')).toContain('postgres restarting');
    } finally {
      transaction.mockRestore();
      await engine.shutdown();
    }
  });

  it('finishes enqueuing a fan-out pass that is still running when it is told to stop', async () => {
    const queueName = `zkpay-wh-stop-${String(Date.now())}`;
    const merchant = await dataSource
      .getRepository(MerchantEntity)
      .save({ displayName: 'Stopping Co', status: 'active' });
    const endpoint = await dataSource.getRepository(WebhookEndpointEntity).save({
      merchantId: merchant.id,
      paymentDigest: null,
      url: 'https://hooks.example.com/stop',
      envelopeVersion: 2,
      status: 'active',
      types: null,
    });
    const engine = new RelayEngine({
      dataSource,
      redis,
      redisUrl: REDIS_URL,
      queueName,
      signingService,
      pollIntervalMs: 20,
      startBullMqWorker: false,
    });
    const committed = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    const runTransaction = dataSource.transaction.bind(dataSource) as (
      work: unknown,
    ) => Promise<unknown>;
    const transaction = vi.spyOn(dataSource, 'transaction').mockImplementation((async (
      work: unknown,
    ) => {
      const eventsCount = await runTransaction(work);
      if (eventsCount !== 0) {
        committed.resolve(undefined);
        await resume.promise;
      }
      return eventsCount;
    }));
    const inspector = new Queue(queueName, { connection: redis });
    await engine.start();
    try {
      const eventId = generateEventId();
      await dataSource.query(
        `INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
         VALUES ($1, 'destination.changed', NULL, $2, '{}'::jsonb, $1)`,
        [eventId, merchant.id],
      );
      await committed.promise;
      const stopped = engine.shutdown();
      setTimeout(() => {
        resume.resolve(undefined);
      }, 100);
      await stopped;

      const jobs = (await inspector.getJobs(['waiting'])) as Array<{
        data: { eventId: string; endpointId: string };
      }>;
      expect(jobs.map((job) => job.data)).toEqual([
        expect.objectContaining({ eventId, endpointId: endpoint.id }),
      ]);
    } finally {
      transaction.mockRestore();
      await inspector.obliterate({ force: true });
      await inspector.close();
    }
  });

  it('fetches and caches Cloud Run metadata OIDC identity tokens and refreshes before expiry', async () => {
    let nowMs = 1_700_000_000_000;
    const calls: Array<{ url: string; flavor: string | null }> = [];
    const makeJwt = (expSec: number): string => {
      const hdr = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url');
      const pay = Buffer.from(JSON.stringify({ aud: 'https://rt.zkpay.cc', exp: expSec })).toString('base64url');
      return `${hdr}.${pay}.sig`;
    };
    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      calls.push({ url, flavor: headers.get('Metadata-Flavor') });
      const expSec = Math.floor(nowMs / 1_000) + 3_600;
      return Promise.resolve(new Response(makeJwt(expSec), { status: 200 }));
    };

    const provider = createGcpMetadataOidcProvider('https://rt.zkpay.cc', {
      fetchFn: fakeFetch,
      nowFn: () => nowMs,
    });

    const t1 = await provider();
    const t2 = await provider();
    expect(t1).toBe(t2);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.flavor).toBe('Google');
    expect(calls[0]?.url).toContain('audience=https%3A%2F%2Frt.zkpay.cc');
    expect(calls[0]?.url).toContain('format=full');

    nowMs += 3_400_000;
    const t3 = await provider();
    expect(t3).not.toBe(t1);
    expect(calls).toHaveLength(2);
  });
});
