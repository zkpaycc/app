import { createServer, type Server } from 'node:http';
import { RegistryProvider } from '@app/chain';
import {
  DeliveryEntity,
  EventEntity,
  MerchantEntity,
  PaymentEntity,
  WebhookEndpointEntity,
  createAppDataSource,
} from '@app/db';
import {
  generateEventId,
  MAX_WEBHOOK_BODY_BYTES,
} from '@app/domain';
import { MemoryEmailTransport } from '@app/notify';
import { LocalDevKeyBackend, SigningService, WEBHOOK_DOMAIN, WEBHOOK_TYPES } from '@app/signing';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { keccak256, recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DELIVERY_WINDOW_MS,
  computeNextAttempt,
} from './backoff.js';
import { HostRateLimiter } from './host-limiter.js';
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

describe('apps/relay & @app/notify (WH-02, WH-03, WH-05, D-167, D-173)', () => {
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
        delivery_attempts, deliveries, events, webhook_endpoints,
        merchants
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

  it('WH-02: backoff follows 30s * 2^(n-1) capped at 6h and exhausts past 72h window', () => {
    const start = new Date('2026-12-20T00:00:00Z');
    const a1 = computeNextAttempt({
      attemptsInWindow: 1,
      windowStartedAt: start,
      now: start,
      randomFn: () => 0.5, // jitter = 1.0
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

  it('WH-02/03/05: delivers EIP-712 signed webhook.ping, promotes verifying -> active, publishes Redis ping + SSE', async () => {
    const received: ReceivedWebhook[] = [];
    const receiver = await startLocalReceiver((req, respond) => {
      received.push(req);
      respond(204);
    });

    try {
      const merchant = await dataSource.getRepository(MerchantEntity).save({
        displayName: 'Relay Test Co',
        alertEmail: 'alerts@relay.test',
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

      // Also insert an internal `payment.state_changed` event -> must publish to SSE, ZERO delivery rows
      const fakeDigest = Buffer.alloc(32, 0x77);
      await dataSource.getRepository(PaymentEntity).save({
        digest: fakeDigest,
        idBytes: Buffer.from('relay-test-id-bytes'),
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
        ref: '23456789AB',
        kind: 'single',
        livemode: true,
        merchantId: merchant.id,
        registeredVia: 'api_key',
        registrantIpHash: Buffer.alloc(32, 1),
        toleranceBps: 0,
        sweepThreshold: '1000000000000000',
        metadata: {},
        merchantReference: null,
        redirectUrl: null,
      });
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
          JSON.stringify({ payment: { digest: fakeDigest.toString('hex') } }),
          `state:${stateEvId}`,
        ],
      );

      const engine = new RelayEngine({
        dataSource,
        redis,
        signingService,
        allowHttpLocalhost: true,
        nodeEnv: 'test',
      });

      await engine.tick();
      await engine.waitForInflight();

      // Verify EIP-712 webhook delivery & cryptographic signature recovery over exact raw body bytes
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

      // Endpoint promoted to `active` & Redis ping result published
      const refreshedEp = await dataSource
        .getRepository(WebhookEndpointEntity)
        .findOneByOrFail({ id: ep.id });
      expect(refreshedEp.status).toBe('active');

      const pingOutcome = await redis.get(`webhook:ping:${pingEventId}`);
      expect(pingOutcome).not.toBeNull();
      expect(JSON.parse(pingOutcome ?? '{}')).toMatchObject({ ok: true, status_code: 204 });

      // `payment.state_changed` created zero delivery rows
      const stateEv = await dataSource
        .getRepository(EventEntity)
        .findOneByOrFail({ id: stateEvId });
      const stateDeliveries = await dataSource
        .getRepository(DeliveryEntity)
        .findBy({ eventSeq: stateEv.seq });
      expect(stateDeliveries).toHaveLength(0);
    } finally {
      await receiver.close();
    }
  });

  it('WH-02: marks body_too_large failed without retry, transitions health failing (24h) -> disabled (7d) with emails, and releases lease on SIGTERM abort', async () => {
    const emailTransport = new MemoryEmailTransport();
    let mode: 'fail500' | 'hang' = 'fail500';
    const pendingRes: Array<() => void> = [];

    const receiver = await startLocalReceiver((_req, respond) => {
      if (mode === 'fail500') {
        respond(500);
      } else {
        pendingRes.push(() => {
          respond(204);
        });
      }
    });

    try {
      const merchant = await dataSource.getRepository(MerchantEntity).save({
        displayName: 'Health Co',
        alertEmail: 'ops@health.test',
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

      // 1. Failing 25h -> transitions to `failing` + sends `endpoint_failing` email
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

      // 2. Oversized event (>65,536 bytes) -> marked `failed` with `last_error = 'body_too_large'`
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
        emailTransport,
        allowHttpLocalhost: true,
        nodeEnv: 'test',
        shutdownGraceMs: 120,
      });

      await engine.tick();
      await engine.waitForInflight();

      const epAfter25h = await dataSource
        .getRepository(WebhookEndpointEntity)
        .findOneByOrFail({ id: ep.id });
      expect(epAfter25h.status).toBe('failing');
      expect(emailTransport.sent.some((m) => m.template === 'endpoint_failing')).toBe(true);

      const bigEvRow = await dataSource.getRepository(EventEntity).findOneByOrFail({ id: bigEv });
      const bigDel = await dataSource
        .getRepository(DeliveryEntity)
        .findOneByOrFail({ eventSeq: bigEvRow.seq, endpointId: ep.id });
      expect(bigDel.status).toBe('failed');
      expect(bigDel.lastError).toBe('body_too_large');

      // 3. Push failingSince past 7 days -> disables endpoint, cancels pending deliveries, sends `endpoint_disabled`
      await dataSource.query(
        `UPDATE webhook_endpoints SET failing_since = now() - interval '8 days' WHERE id = $1`,
        [ep.id],
      );
      await dataSource.query(
        `UPDATE deliveries SET next_attempt_at = now() - interval '1 second' WHERE endpoint_id = $1 AND status = 'pending'`,
        [ep.id],
      );
      await engine.tick();
      await engine.waitForInflight();

      const epAfter8d = await dataSource
        .getRepository(WebhookEndpointEntity)
        .findOneByOrFail({ id: ep.id });
      expect(epAfter8d.status).toBe('disabled');
      expect(emailTransport.sent.some((m) => m.template === 'endpoint_disabled')).toBe(true);

      // 4. Graceful SIGTERM abort releases hung delivery lease back to `pending` (`D-173`)
      mode = 'hang';
      const epHang = await dataSource.getRepository(WebhookEndpointEntity).save({
        merchantId: merchant.id,
        paymentDigest: null,
        url: receiver.url,
        envelopeVersion: 2,
        status: 'active',
      });
      const hangEvId = generateEventId();
      await dataSource.query(
        `
        INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
        VALUES ($1, 'destination.changed', NULL, $2, $3::jsonb, $4)
        `,
        [
          hangEvId,
          merchant.id,
          JSON.stringify({
            merchant_id: merchant.id,
            change: {
              id: '00000000-0000-0000-0000-000000000003',
              action: 'add',
              family: 'eip155',
              old: null,
              new: 'eip155:8453:0x1111111111111111111111111111111111111111',
              signed_by: 'eip155:8453:0x2222222222222222222222222222222222222222',
              applied_at: '2026-12-20T00:00:00Z',
            },
          }),
          `dest:${hangEvId}`,
        ],
      );

      await engine.tick();
      // Give HTTP request a moment to reach the hung receiver, then trigger graceful SIGTERM shutdown
      await new Promise((r) => setTimeout(r, 60));
      await engine.shutdown();

      const hangEvRow = await dataSource
        .getRepository(EventEntity)
        .findOneByOrFail({ id: hangEvId });
      const hangDel = await dataSource
        .getRepository(DeliveryEntity)
        .findOneByOrFail({ eventSeq: hangEvRow.seq, endpointId: epHang.id });
      expect(hangDel.status).toBe('pending');
      expect(hangDel.leaseUntil).toBeNull();
    } finally {
      for (const fn of pendingRes) fn();
      await receiver.close();
    }
  });
});
