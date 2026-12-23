import {
  EventEntity,
  WebhookDeliveryEntity,
  WebhookEndpointEntity,
  ZKPAY_QUEUES,
  parseBullMqConnection,
  setCachedPayerProjection,
  type WebhookJobData,
} from '@app/db';
import {
  WebhookBodyTooLargeError,
  createLogger,
  renderEvent,
  type EventRowLike,
  type PayerPaymentProjection,
  type StructuredLogger,
} from '@app/domain';
import { SsrfHttpError, ssrfSafePost, type SsrfPostRequest } from '@app/http';
import {
  LogEmailTransport,
  sendOwnerEmail,
  type EmailTransport,
} from '@app/notify';
import { SigningService } from '@app/signing';
import { encodeId } from '@zkpay/core';
import { DelayedError, Queue, UnrecoverableError, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { Client as PgClient } from 'pg';
import type { DataSource } from 'typeorm';
import { keccak256 } from 'viem';
import {
  ENDPOINT_DISABLED_THRESHOLD_MS,
  ENDPOINT_FAILING_THRESHOLD_MS,
  computeNextAttempt,
} from './backoff.js';
import { HostRateLimiter } from './host-limiter.js';
import type { RealtimeAuthTokenProvider } from './oidc-token.js';

const MAX_INFLIGHT_PER_ENDPOINT = 4;
const DEFAULT_SHUTDOWN_GRACE_MS = 7_500; // Inside Cloud Run 10s SIGTERM window (`D-173`)
const REALTIME_PUSH_TIMEOUT_MS = 3_000;

export interface RelayMetrics {
  fannedOutEvents: number;
  realtimePushed: number;
  projectionCacheUpdated: number;
  deliveriesSucceeded: number;
  deliveriesRetried: number;
  deliveriesFailed: number;
  bodyTooLarge: number;
  hostRateLimited: number;
  pingsSucceeded: number;
  pingsFailed: number;
}

export interface RelayEngineOptions {
  readonly dataSource: DataSource;
  readonly redis?: Redis;
  /** Redis connection URL for BullMQ 6 `zkpay-webhooks` Queue + Worker. */
  readonly redisUrl?: string;
  readonly redisCaCertPem?: string;
  readonly realtimePushUrl?: string;
  readonly realtimeAuthTokenProvider?: RealtimeAuthTokenProvider;
  readonly signingService: SigningService;
  readonly emailTransport?: EmailTransport;
  readonly hostLimiter?: HostRateLimiter;
  readonly maxConcurrency?: number;
  readonly pollIntervalMs?: number;
  readonly shutdownGraceMs?: number;
  readonly allowHttpLocalhost?: boolean;
  readonly nodeEnv?: string;
  readonly databaseUrlForListen?: string;
  readonly logger?: StructuredLogger;
  /** Injectable HTTP post function for deterministic webhook tests. */
  readonly postFn?: (req: SsrfPostRequest) => Promise<{
    readonly statusCode: number;
    readonly durationMs: number;
    readonly pinnedAddress: string;
  }>;
  /** Injectable fetch function for deterministic realtime push tests. */
  readonly realtimeFetchFn?: typeof fetch;
  readonly nowFn?: () => Date;
  readonly randomFn?: () => number;
  /** Starts the BullMQ 6 Worker automatically on `start()` (default `true` when `redisUrl` is provided). */
  readonly startBullMqWorker?: boolean;
  /** Override BullMQ queue name (defaults to `ZKPAY_QUEUES.webhooks`; useful for test isolation). */
  readonly queueName?: string;
}

export interface WebhookAttemptResult {
  readonly outcome: 'succeeded' | 'retrying' | 'failed' | 'rate_limited' | 'skipped';
  readonly nextDelayMs?: number;
  readonly errorCode?: string;
}

/**
 * Core webhook relay, Redis payer-projection updater, and Cloudflare DO realtime publisher
 * powered by **BullMQ 6** (`WH-02`, `WH-03`, `WH-05`, `D-167`, `D-173`):
 * - Outbox fan-out from `events WHERE fanned_out_at IS NULL FOR UPDATE SKIP LOCKED`
 * - Updates Redis payer projection cache (`zkpay:proj:<digest>`) on every payment event
 * - Pushes non-blocking realtime frames to Cloudflare Durable Objects (`POST /internal/publish/:digest`)
 * - Enqueues every webhook delivery onto BullMQ 6 (`zkpay-webhooks`) with deterministic `jobId`,
 *   3-day exponential backoff, `DelayedError` host/endpoint rate-limiting, and append-only audit
 *   rows in `webhook_deliveries`
 * - Signs every attempt fresh via `@app/signing` (`signWebhook` -> EIP-712 `eip712v1`)
 * - Delivers via `@app/http` (`ssrfSafePost`, zero redirects, pinned IP, 64 KiB cap)
 * - Handles `webhook.ping` endpoint promotion + Redis `webhook:ping:<event_id>` notification
 * - Tracks endpoint health (`failing` at 24h, `disabled` at 7d) + best-effort `@app/notify` email
 */
export class RelayEngine {
  private readonly ds: DataSource;
  private readonly redis: Redis | undefined;
  private readonly redisUrl: string | undefined;
  private readonly redisCaCertPem: string | undefined;
  private readonly realtimePushUrl: string | undefined;
  private readonly realtimeAuthTokenProvider: RealtimeAuthTokenProvider | undefined;
  private readonly signingService: SigningService;
  private readonly emailTransport: EmailTransport;
  private readonly hostLimiter: HostRateLimiter;
  private readonly maxConcurrency: number;
  private readonly pollIntervalMs: number;
  private readonly shutdownGraceMs: number;
  private readonly allowHttpLocalhost: boolean;
  private readonly nodeEnv: string;
  private readonly databaseUrlForListen: string | undefined;
  private readonly logger: StructuredLogger;
  private readonly postFn: (req: SsrfPostRequest) => Promise<{
    readonly statusCode: number;
    readonly durationMs: number;
    readonly pinnedAddress: string;
  }>;
  private readonly realtimeFetchFn: typeof fetch;
  private readonly nowFn: () => Date;
  private readonly randomFn: (() => number) | undefined;
  private readonly startBullMqWorker: boolean;
  private readonly queueName: string;

  readonly metrics: RelayMetrics = {
    fannedOutEvents: 0,
    realtimePushed: 0,
    projectionCacheUpdated: 0,
    deliveriesSucceeded: 0,
    deliveriesRetried: 0,
    deliveriesFailed: 0,
    bodyTooLarge: 0,
    hostRateLimited: 0,
    pingsSucceeded: 0,
    pingsFailed: 0,
  };

  private queue: Queue<WebhookJobData> | undefined;
  private worker: Worker<WebhookJobData> | undefined;
  private running = false;
  private stopping = false;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private listenClient: PgClient | undefined;
  private readonly inflightControllers = new Set<AbortController>();
  private readonly inflightByEndpoint = new Map<string, number>();
  private readonly fanOutPasses = new Set<Promise<void>>();

  constructor(options: RelayEngineOptions) {
    this.ds = options.dataSource;
    this.redis = options.redis;
    this.redisUrl = options.redisUrl;
    this.redisCaCertPem = options.redisCaCertPem;
    this.realtimePushUrl = options.realtimePushUrl?.replace(/\/+$/, '');
    this.realtimeAuthTokenProvider = options.realtimeAuthTokenProvider;
    this.signingService = options.signingService;
    this.emailTransport = options.emailTransport ?? new LogEmailTransport();
    this.hostLimiter =
      options.hostLimiter ??
      new HostRateLimiter({
        ...(options.redis !== undefined ? { redis: options.redis } : {}),
      });
    this.maxConcurrency = options.maxConcurrency ?? 64;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.allowHttpLocalhost = options.allowHttpLocalhost === true;
    this.nodeEnv = options.nodeEnv ?? 'development';
    this.databaseUrlForListen = options.databaseUrlForListen;
    this.logger = options.logger ?? createLogger('relay');
    this.postFn = options.postFn ?? ssrfSafePost;
    this.realtimeFetchFn = options.realtimeFetchFn ?? fetch;
    this.nowFn = options.nowFn ?? (() => new Date());
    this.randomFn = options.randomFn;
    this.startBullMqWorker = options.startBullMqWorker ?? true;
    this.queueName = options.queueName ?? ZKPAY_QUEUES.webhooks;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopping = false;

    if (this.redisUrl !== undefined) {
      const connection = parseBullMqConnection(this.redisUrl, {
        ...(this.redisCaCertPem !== undefined ? { caCertPem: this.redisCaCertPem } : {}),
      });
      this.queue = new Queue<WebhookJobData>(this.queueName, { connection });

      if (this.startBullMqWorker) {
        this.worker = new Worker<WebhookJobData>(
          this.queueName,
          async (job, token) => {
            await this.runBullMqJob(job, token);
          },
          {
            connection,
            concurrency: this.maxConcurrency,
            lockDuration: 30_000,
            settings: {
              backoffStrategy: (attemptsMade, _type, _err, job) => {
                const rawData: unknown = job?.data;
                const startedMs =
                  typeof rawData === 'object' &&
                  rawData !== null &&
                  'windowStartedAtMs' in rawData &&
                  typeof (rawData as { windowStartedAtMs?: unknown }).windowStartedAtMs === 'number'
                    ? (rawData as { windowStartedAtMs: number }).windowStartedAtMs
                    : this.nowFn().getTime();
                const windowStartedAt = new Date(startedMs);
                const next = computeNextAttempt({
                  attemptsInWindow: Math.max(1, attemptsMade),
                  windowStartedAt,
                  now: this.nowFn(),
                  ...(this.randomFn !== undefined ? { randomFn: this.randomFn } : {}),
                });
                if (next.exhausted) {
                  return -1;
                }
                return Math.max(100, next.nextAttemptAt.getTime() - this.nowFn().getTime());
              },
            },
          },
        );
        await this.worker.waitUntilReady();
      }
    }

    if (this.databaseUrlForListen !== undefined) {
      await this.startPgListener(this.databaseUrlForListen);
    }

    this.pollTimer = setInterval(() => {
      this.triggerFanOut();
    }, this.pollIntervalMs);
    this.pollTimer.unref();
    this.triggerFanOut();
  }

  isRunning(): boolean {
    return this.running && (this.worker?.isRunning() ?? true);
  }

  private triggerFanOut(): void {
    if (this.stopping) return;
    const pass = this.fanOutEvents().then(
      () => {},
      (error: unknown) => {
        this.logger.warn('relay_fan_out_failed', { error });
      },
    );
    this.fanOutPasses.add(pass);
    void pass.then(() => this.fanOutPasses.delete(pass));
  }

  private async startPgListener(connectionString: string): Promise<void> {
    try {
      const client = new PgClient({ connectionString });
      await client.connect();
      client.on('notification', () => {
        this.triggerFanOut();
      });
      client.on('error', () => {
        // Polling fallback continues seamlessly
      });
      await client.query('LISTEN zkpay_events');
      this.listenClient = client;
    } catch {
      // Polling fallback still guarantees delivery
    }
  }

  /**
   * Claims unfanned events (`FOR UPDATE SKIP LOCKED`), marks `fanned_out_at`, refreshes Redis
   * payer projection cache, pushes realtime frames to Cloudflare DO, and enqueues matching
   * webhook deliveries onto BullMQ 6 (`zkpay-webhooks`).
   */
  async fanOutEvents(limit = 100): Promise<{
    readonly eventsCount: number;
    readonly queuedJobs: readonly WebhookJobData[];
  }> {
    const realtimeItems: Array<{
      readonly digestHex: string;
      readonly paymentId: string | null;
      readonly seq: number;
      readonly id: string;
      readonly type: string;
      readonly stateVersion: number | null;
      readonly payment: PayerPaymentProjection | null;
    }> = [];
    const jobsToEnqueue: Array<{ readonly data: WebhookJobData; readonly isPing: boolean }> = [];
    const nowMs = this.nowFn().getTime();

    const eventsCount = await this.ds.transaction(async (mgr) => {
      const rows: Array<{
        seq: string;
        id: string;
        type: string;
        digest: Buffer | null;
        payment_id_bytes: Buffer | null;
        merchant_id: string | null;
        data: Record<string, unknown>;
      }> = await mgr.query(
        `
        SELECT e.seq::text AS seq, e.id, e.type, e.digest, p.id_bytes AS payment_id_bytes, e.merchant_id, e.data
        FROM events e
        LEFT JOIN payments p ON p.digest = e.digest
        WHERE e.fanned_out_at IS NULL
        ORDER BY e.seq ASC
        LIMIT $1
        FOR UPDATE OF e SKIP LOCKED
        `,
        [limit],
      );

      if (rows.length === 0) return 0;

      for (const ev of rows) {
        if (ev.digest !== null) {
          const payment =
            typeof ev.data['payment'] === 'object' && ev.data['payment'] !== null
              ? (ev.data['payment'] as PayerPaymentProjection & { readonly sequence?: unknown })
              : null;
          const paymentId =
            typeof payment?.id === 'string' && payment.id.length > 0
              ? payment.id
              : ev.payment_id_bytes !== null
                ? encodeId(ev.payment_id_bytes)
                : null;
          const stateVersion =
            typeof ev.data['state_version'] === 'number'
              ? ev.data['state_version']
              : typeof payment?.sequence === 'number'
                ? payment.sequence
                : null;
          realtimeItems.push({
            digestHex: ev.digest.toString('hex'),
            paymentId,
            seq: Number(ev.seq),
            id: ev.id,
            type: ev.type,
            stateVersion,
            payment,
          });
        }

        // `payment.state_changed` is realtime-only (no webhook deliveries)
        if (ev.type === 'payment.state_changed') {
          await mgr.query(`UPDATE events SET fanned_out_at = now() WHERE seq = $1`, [ev.seq]);
          continue;
        }

        const targets: Array<{ id: string; envelope_version: number }> = [];

        if (ev.type === 'webhook.ping') {
          const endpointId =
            typeof ev.data['endpoint_id'] === 'string' ? ev.data['endpoint_id'] : null;
          if (endpointId !== null) {
            const epRows: Array<{ id: string; envelope_version: number }> = await mgr.query(
              `SELECT id, envelope_version FROM webhook_endpoints WHERE id = $1 AND deleted_at IS NULL`,
              [endpointId],
            );
            targets.push(...epRows);
          }
        } else if (ev.type.startsWith('destination.')) {
          if (ev.merchant_id !== null) {
            const epRows: Array<{ id: string; envelope_version: number }> = await mgr.query(
              `
              SELECT id, envelope_version
              FROM webhook_endpoints
              WHERE merchant_id = $1
                AND deleted_at IS NULL
                AND status IN ('active', 'failing')
                AND (types IS NULL OR $2 = ANY(types))
              `,
              [ev.merchant_id, ev.type],
            );
            targets.push(...epRows);
          }
        } else if (ev.type.startsWith('payment.')) {
          if (ev.digest !== null) {
            const ownerRows: Array<{ merchant_id: string | null }> = await mgr.query(
              `SELECT merchant_id FROM payments WHERE digest = $1`,
              [ev.digest],
            );
            const merchantId = ownerRows[0]?.merchant_id ?? ev.merchant_id;
            if (merchantId !== null) {
              const epRows: Array<{ id: string; envelope_version: number }> = await mgr.query(
                `
                SELECT id, envelope_version
                FROM webhook_endpoints
                WHERE merchant_id = $1
                  AND deleted_at IS NULL
                  AND status IN ('active', 'failing')
                  AND (types IS NULL OR $2 = ANY(types))
                `,
                [merchantId, ev.type],
              );
              targets.push(...epRows);
            }

            const inlineRows: Array<{ id: string; envelope_version: number }> = await mgr.query(
              `
              SELECT id, envelope_version
              FROM webhook_endpoints
              WHERE merchant_id IS NULL
                AND payment_digest = $1
                AND deleted_at IS NULL
                AND status IN ('active', 'failing')
              `,
              [ev.digest],
            );
            targets.push(...inlineRows);
          }
        }

        for (const t of targets) {
          jobsToEnqueue.push({
            isPing: ev.type === 'webhook.ping',
            data: {
              eventSeq: ev.seq,
              eventId: ev.id,
              endpointId: t.id,
              envelopeVersion: t.envelope_version,
              windowStartedAtMs: nowMs,
            },
          });
        }

        await mgr.query(`UPDATE events SET fanned_out_at = now() WHERE seq = $1`, [ev.seq]);
      }

      return rows.length;
    });

    this.metrics.fannedOutEvents += eventsCount;

    // Post-commit 1: update Redis payer projection cache + push non-blocking realtime DO frame
    for (const item of realtimeItems) {
      if (this.redis !== undefined && item.payment !== null && item.stateVersion !== null) {
        await this.cachePayerProjection(
          this.redis,
          item.digestHex,
          item.stateVersion,
          item.payment,
        );
      }
      if (this.realtimePushUrl !== undefined && !this.stopping) {
        await this.pushRealtimeFrame(item).catch(() => {
          // Best-effort realtime push: checkout clients reconcile via GET /v2/payments/:key
        });
      }
    }

    // Post-commit 2: enqueue webhook jobs onto BullMQ 6 with deterministic jobIds
    if (this.queue !== undefined && jobsToEnqueue.length > 0) {
      await this.queue.addBulk(
        jobsToEnqueue.map(({ data, isPing }) => ({
          name: isPing ? 'ping' : 'deliver',
          data,
          opts: {
            jobId: `wh_${data.eventSeq}_${data.endpointId}`,
            attempts: isPing ? 1 : 64,
            ...(isPing ? {} : { backoff: { type: 'zkpay_webhook' } }),
            removeOnComplete: { count: 1_000, age: 3_600 },
            removeOnFail: { count: 5_000, age: 7 * 86_400 },
          },
        })),
      );
    }

    return {
      eventsCount,
      queuedJobs: jobsToEnqueue.map((j) => j.data),
    };
  }

  /** Never throws: the events are already marked as fanned out, so their webhooks must follow. */
  private async cachePayerProjection(
    redis: Redis,
    digestHex: string,
    stateVersion: number,
    payment: PayerPaymentProjection,
  ): Promise<void> {
    try {
      await setCachedPayerProjection(redis, digestHex, stateVersion, payment);
      this.metrics.projectionCacheUpdated += 1;
    } catch (error) {
      this.logger.warn('relay_projection_cache_failed', { digest: digestHex, error });
    }
  }

  private async pushRealtimeFrame(item: {
    readonly digestHex: string;
    readonly paymentId: string | null;
    readonly seq: number;
    readonly id: string;
    readonly type: string;
    readonly stateVersion: number | null;
    readonly payment: PayerPaymentProjection | null;
  }): Promise<void> {
    if (this.realtimePushUrl === undefined || item.paymentId === null) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, REALTIME_PUSH_TIMEOUT_MS);
    timer.unref();
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (this.realtimeAuthTokenProvider !== undefined) {
        const token = await this.realtimeAuthTokenProvider();
        if (token !== undefined && token.length > 0) {
          headers['authorization'] = `Bearer ${token}`;
        }
      }
      const res = await this.realtimeFetchFn(
        `${this.realtimePushUrl}/internal/publish/${encodeURIComponent(item.paymentId)}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            seq: item.seq,
            id: item.id,
            type: item.type,
            ...(item.stateVersion !== null ? { state_version: item.stateVersion } : {}),
            ...(item.payment !== null ? { payment: item.payment } : {}),
          }),
          signal: controller.signal,
        },
      );
      if (res.ok) {
        this.metrics.realtimePushed += 1;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async runBullMqJob(job: Job<WebhookJobData>, token?: string): Promise<void> {
    const endpointId = job.data.endpointId;
    const currentInflight = this.inflightByEndpoint.get(endpointId) ?? 0;
    if (currentInflight >= MAX_INFLIGHT_PER_ENDPOINT) {
      await job.moveToDelayed(Date.now() + 250, token);
      throw new DelayedError();
    }

    const controller = new AbortController();
    this.inflightControllers.add(controller);
    this.inflightByEndpoint.set(endpointId, currentInflight + 1);

    try {
      const attemptNum = job.attemptsMade + 1;
      const result = await this.processWebhookJob(job.data, attemptNum, controller.signal);

      if (result.outcome === 'rate_limited') {
        await job.moveToDelayed(Date.now() + 200, token);
        throw new DelayedError();
      }
      if (result.outcome === 'retrying') {
        throw new Error(result.errorCode ?? 'webhook_delivery_retry');
      }
      if (result.outcome === 'failed') {
        throw new UnrecoverableError(result.errorCode ?? 'webhook_delivery_failed');
      }
    } finally {
      this.inflightControllers.delete(controller);
      const remaining = (this.inflightByEndpoint.get(endpointId) ?? 1) - 1;
      if (remaining <= 0) this.inflightByEndpoint.delete(endpointId);
      else this.inflightByEndpoint.set(endpointId, remaining);
    }
  }

  /**
   * Executes a single webhook delivery attempt cleanly (invoked by the BullMQ 6 worker and also
   * directly callable in deterministic clock-injected unit tests).
   */
  async processWebhookJob(
    data: WebhookJobData,
    attemptNum: number,
    signal?: AbortSignal,
  ): Promise<WebhookAttemptResult> {
    const event = await this.ds.getRepository(EventEntity).findOneBy({ seq: data.eventSeq });
    const endpoint = await this.ds
      .getRepository(WebhookEndpointEntity)
      .findOneBy({ id: data.endpointId });

    if (event === null || endpoint === null || endpoint.deletedAt !== null) {
      return { outcome: 'skipped' };
    }

    const isPing = event.type === 'webhook.ping';
    if (!isPing && endpoint.status === 'disabled') {
      return { outcome: 'skipped' };
    }

    const targetUrl = isPing && endpoint.pendingUrl !== null ? endpoint.pendingUrl : endpoint.url;

    // 1. Render exact canonical bytes (`WH-01`)
    const eventRow: EventRowLike = {
      id: event.id,
      type: event.type,
      created_at: event.createdAt,
      data: event.data,
    };

    let bodyBytes: Uint8Array;
    try {
      bodyBytes = renderEvent(eventRow, 2);
    } catch (err) {
      if (err instanceof WebhookBodyTooLargeError) {
        this.metrics.bodyTooLarge += 1;
        this.metrics.deliveriesFailed += 1;
        await this.ds.getRepository(WebhookDeliveryEntity).save({
          eventSeq: data.eventSeq,
          endpointId: data.endpointId,
          attempt: attemptNum,
          status: 'failed',
          statusCode: null,
          durationMs: 0,
          error: 'body_too_large',
          signerAddress: null,
        });
        return { outcome: 'failed', errorCode: 'body_too_large' };
      }
      throw err;
    }

    // 2. Per-host rate limit (10 req/s burst 20 via Redis Lua)
    let targetHost: string;
    try {
      targetHost = new URL(targetUrl).hostname;
    } catch {
      return this.recordDeliveryFailure({
        data,
        attemptNum,
        event,
        endpoint,
        isPing,
        statusCode: null,
        durationMs: 0,
        errorCode: 'invalid_url',
        signerAddress: null,
      });
    }

    const allowed = await this.hostLimiter.tryConsume(targetHost);
    if (!allowed) {
      this.metrics.hostRateLimited += 1;
      return { outcome: 'rate_limited' };
    }

    // 3. Sign fresh EIP-712 typed data via `@app/signing` (`WH-03`, `D-167`)
    const now = this.nowFn();
    const timestampSec = BigInt(Math.floor(now.getTime() / 1000));
    const bodyHash = keccak256(bodyBytes);
    const signatures = await this.signingService.signWebhook({
      id: event.id,
      timestamp: timestampSec,
      bodyHash,
    });
    const signatureHeader = SigningService.formatWebhookSignatureHeader(signatures);
    const primarySigner = signatures[0]?.signer ?? null;

    // 4. Send via WH-04 SSRF-safe HTTP client
    const startMs = Date.now();
    try {
      const resp = await this.postFn({
        url: targetUrl,
        headers: {
          'content-type': 'application/json',
          'user-agent': 'zkpay-webhooks/2',
          'webhook-id': event.id,
          'webhook-timestamp': timestampSec.toString(10),
          'webhook-signature': signatureHeader,
        },
        body: bodyBytes,
        ...(signal !== undefined ? { signal } : {}),
        allowHttpLocalhost: this.allowHttpLocalhost,
        nodeEnv: this.nodeEnv,
      });

      if (resp.statusCode >= 200 && resp.statusCode < 300) {
        await this.recordDeliverySuccess({
          data,
          attemptNum,
          event,
          endpoint,
          isPing,
          statusCode: resp.statusCode,
          durationMs: resp.durationMs,
          signerAddress: primarySigner,
        });
        return { outcome: 'succeeded' };
      }

      return await this.recordDeliveryFailure({
        data,
        attemptNum,
        event,
        endpoint,
        isPing,
        statusCode: resp.statusCode,
        durationMs: resp.durationMs,
        errorCode: `http_${String(resp.statusCode)}`,
        signerAddress: primarySigner,
      });
    } catch (err) {
      if (this.stopping && signal?.aborted === true) {
        return { outcome: 'retrying', errorCode: 'shutdown_abort' };
      }

      const durationMs = Math.max(0, Date.now() - startMs);
      const errorCode =
        err instanceof SsrfHttpError
          ? err.code
          : err instanceof Error
            ? err.name.toLowerCase()
            : 'network_error';

      return this.recordDeliveryFailure({
        data,
        attemptNum,
        event,
        endpoint,
        isPing,
        statusCode: null,
        durationMs,
        errorCode,
        signerAddress: primarySigner,
      });
    }
  }

  private async recordDeliverySuccess(params: {
    readonly data: WebhookJobData;
    readonly attemptNum: number;
    readonly event: EventEntity;
    readonly endpoint: WebhookEndpointEntity;
    readonly isPing: boolean;
    readonly statusCode: number;
    readonly durationMs: number;
    readonly signerAddress: string | null;
  }): Promise<void> {
    const now = this.nowFn();

    await this.ds.transaction(async (mgr) => {
      await mgr.getRepository(WebhookDeliveryEntity).save({
        eventSeq: params.data.eventSeq,
        endpointId: params.data.endpointId,
        attempt: params.attemptNum,
        status: 'succeeded',
        statusCode: params.statusCode,
        durationMs: params.durationMs,
        error: null,
        signerAddress: params.signerAddress,
        createdAt: now,
      });

      if (params.isPing) {
        if (params.endpoint.pendingUrl !== null) {
          await mgr.query(
            `
            UPDATE webhook_endpoints
            SET url = pending_url,
                pending_url = NULL,
                status = 'active',
                failing_since = NULL,
                updated_at = $2
            WHERE id = $1
            `,
            [params.endpoint.id, now],
          );
        } else {
          await mgr.query(
            `
            UPDATE webhook_endpoints
            SET status = 'active',
                failing_since = NULL,
                updated_at = $2
            WHERE id = $1
            `,
            [params.endpoint.id, now],
          );
        }
      } else if (params.endpoint.merchantId !== null) {
        await mgr.query(
          `
          UPDATE webhook_endpoints
          SET status = CASE WHEN status = 'failing' THEN 'active' ELSE status END,
              failing_since = NULL,
              updated_at = $2
          WHERE id = $1 AND (failing_since IS NOT NULL OR status = 'failing')
          `,
          [params.endpoint.id, now],
        );
      }
    });

    this.metrics.deliveriesSucceeded += 1;
    if (params.isPing) {
      this.metrics.pingsSucceeded += 1;
      await this.publishPingOutcome(params.event.id, {
        ok: true,
        status_code: params.statusCode,
      });
    }
  }

  private async recordDeliveryFailure(params: {
    readonly data: WebhookJobData;
    readonly attemptNum: number;
    readonly event: EventEntity;
    readonly endpoint: WebhookEndpointEntity;
    readonly isPing: boolean;
    readonly statusCode: number | null;
    readonly durationMs: number;
    readonly errorCode: string;
    readonly signerAddress: string | null;
  }): Promise<WebhookAttemptResult> {
    const now = this.nowFn();
    const windowStartedAt = new Date(params.data.windowStartedAtMs);

    const next = params.isPing
      ? ({ exhausted: true } as const)
      : computeNextAttempt({
          attemptsInWindow: Math.max(1, params.attemptNum),
          windowStartedAt,
          now,
          ...(this.randomFn !== undefined ? { randomFn: this.randomFn } : {}),
        });

    const deliveryStatus: 'retrying' | 'failed' = next.exhausted ? 'failed' : 'retrying';

    const ownerEmailTemplate = await this.ds.transaction(
      async (mgr): Promise<'endpoint_failing' | 'endpoint_disabled' | null> => {
        let emailTpl: 'endpoint_failing' | 'endpoint_disabled' | null = null;

        await mgr.getRepository(WebhookDeliveryEntity).save({
          eventSeq: params.data.eventSeq,
          endpointId: params.data.endpointId,
          attempt: params.attemptNum,
          status: deliveryStatus,
          statusCode: params.statusCode,
          durationMs: params.durationMs,
          error: params.errorCode,
          signerAddress: params.signerAddress,
          createdAt: now,
        });

        if (params.isPing) return null;

        if (params.endpoint.merchantId !== null) {
          const freshEp = await mgr
            .getRepository(WebhookEndpointEntity)
            .findOneBy({ id: params.endpoint.id });
          if (freshEp !== null && freshEp.deletedAt === null) {
            const failingSince = freshEp.failingSince ?? now;
            const failingElapsedMs = now.getTime() - failingSince.getTime();

            if (
              freshEp.status !== 'disabled' &&
              failingElapsedMs >= ENDPOINT_DISABLED_THRESHOLD_MS
            ) {
              freshEp.status = 'disabled';
              freshEp.failingSince = failingSince;
              freshEp.disabledAt = now;
              freshEp.updatedAt = now;
              await mgr.getRepository(WebhookEndpointEntity).save(freshEp);
              emailTpl = 'endpoint_disabled';
            } else if (
              freshEp.status === 'active' &&
              failingElapsedMs >= ENDPOINT_FAILING_THRESHOLD_MS
            ) {
              freshEp.status = 'failing';
              freshEp.failingSince = failingSince;
              freshEp.updatedAt = now;
              await mgr.getRepository(WebhookEndpointEntity).save(freshEp);
              emailTpl = 'endpoint_failing';
            } else if (freshEp.failingSince === null) {
              freshEp.failingSince = failingSince;
              freshEp.updatedAt = now;
              await mgr.getRepository(WebhookEndpointEntity).save(freshEp);
            }
          }
        }
        return emailTpl;
      },
    );

    if (params.isPing) {
      this.metrics.pingsFailed += 1;
      await this.publishPingOutcome(params.event.id, {
        ok: false,
        ...(params.statusCode !== null ? { status_code: params.statusCode } : {}),
        error: params.errorCode,
      });
    } else if (deliveryStatus === 'failed') {
      this.metrics.deliveriesFailed += 1;
    } else {
      this.metrics.deliveriesRetried += 1;
    }

    if (ownerEmailTemplate !== null && params.endpoint.merchantId !== null) {
      await sendOwnerEmail(
        this.ds,
        this.emailTransport,
        params.endpoint.merchantId,
        ownerEmailTemplate,
        { endpoint_id: params.endpoint.id, url: params.endpoint.url },
      ).catch(() => {});
    }

    const nextDelayMs = next.exhausted
      ? undefined
      : Math.max(100, next.nextAttemptAt.getTime() - now.getTime());

    return {
      outcome: deliveryStatus,
      ...(nextDelayMs !== undefined ? { nextDelayMs } : {}),
      errorCode: params.errorCode,
    };
  }

  private async publishPingOutcome(
    eventId: string,
    outcome: { readonly ok: boolean; readonly status_code?: number; readonly error?: string },
  ): Promise<void> {
    if (this.redis === undefined) return;
    const key = `webhook:ping:${eventId}`;
    const payload = JSON.stringify(outcome);
    try {
      await this.redis.set(key, payload, 'EX', 60);
      await this.redis.publish(key, payload);
    } catch {
      // Non-fatal
    }
  }

  /**
   * Graceful SIGTERM shutdown inside Cloud Run's 10s window (`WH-02`, `D-173`):
   * stops polling/claiming new work, aborts stragglers after `shutdownGraceMs` (default 7.5s),
   * closes the BullMQ 6 worker & queue cleanly, and closes the PG listener. A fan-out pass already
   * marked its events as fanned out, so the queue stays open until that pass has enqueued them.
   */
  async shutdown(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.running = false;

    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }

    if (this.listenClient !== undefined) {
      await this.listenClient.end().catch(() => {});
      this.listenClient = undefined;
    }

    const graceTimer =
      this.inflightControllers.size > 0
        ? setTimeout(() => {
            for (const c of this.inflightControllers) {
              c.abort(new SsrfHttpError('timeout', 'Relay SIGTERM shutdown abort'));
            }
          }, this.shutdownGraceMs)
        : undefined;

    try {
      if (this.worker !== undefined) {
        await this.worker.close();
        this.worker = undefined;
      }
      await Promise.all(this.fanOutPasses);
      if (this.queue !== undefined) {
        await this.queue.close();
        this.queue = undefined;
      }
    } finally {
      if (graceTimer !== undefined) clearTimeout(graceTimer);
    }
  }
}
