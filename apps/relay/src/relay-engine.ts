import {
  DeliveryAttemptEntity,
  DeliveryEntity,
  EventEntity,
  WebhookEndpointEntity,
  unwrapReturningRows,
} from '@app/db';
import {
  WebhookBodyTooLargeError,
  renderEvent,
  type EventRowLike,
} from '@app/domain';
import { SsrfHttpError, ssrfSafePost, type SsrfPostRequest } from '@app/http';
import {
  LogEmailTransport,
  sendOwnerEmail,
  type EmailTransport,
} from '@app/notify';
import { SigningService } from '@app/signing';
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

const MAX_INFLIGHT_PER_ENDPOINT = 4;
const DELIVERY_LEASE_SECONDS = 30;
const DEFAULT_SHUTDOWN_GRACE_MS = 7_500; // Inside Cloud Run 10s SIGTERM window (`D-173`)

export interface RelayMetrics {
  fannedOutEvents: number;
  ssePublished: number;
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
  readonly signingService: SigningService;
  readonly emailTransport?: EmailTransport;
  readonly hostLimiter?: HostRateLimiter;
  readonly maxConcurrency?: number;
  readonly pollIntervalMs?: number;
  readonly shutdownGraceMs?: number;
  readonly allowHttpLocalhost?: boolean;
  readonly nodeEnv?: string;
  readonly egressProxyUrl?: string;
  readonly databaseUrlForListen?: string;
  readonly postFn?: (req: SsrfPostRequest) => Promise<{
    readonly statusCode: number;
    readonly durationMs: number;
    readonly pinnedAddress: string;
  }>;
  readonly nowFn?: () => Date;
  readonly randomFn?: () => number;
}

interface ClaimedDeliveryRow {
  readonly delivery_id: string;
  readonly event_seq: string;
  readonly endpoint_id: string;
  readonly envelope_version: number;
  readonly attempts: number;
  readonly window_started_at: Date | string;
}

/**
 * Core webhook relay & SSE publisher (`WH-02`, `WH-03`, `WH-05`, `D-167`, `D-173`).
 * - Outbox fan-out from `events WHERE fanned_out_at IS NULL FOR UPDATE SKIP LOCKED`
 * - Publishes every payment event (including `payment.state_changed`) to Redis `payment:<digest>`
 * - Claims deliveries with 30s lease & max 4 in-flight per endpoint + 64 global concurrency
 * - Signs every attempt fresh via `@app/signing` (`signWebhook` -> EIP-712 `eip712v1`)
 * - Delivers via `@app/http` (`ssrfSafePost`, zero redirects, pinned IP, 64 KiB cap)
 * - Handles `webhook.ping` endpoint promotion + Redis `webhook:ping:<event_id>` publish
 * - Tracks endpoint health (`failing` at 24h, `disabled` at 7d) + best-effort `@app/notify` email
 * - Graceful SIGTERM abort inside Cloud Run's 10s window, releasing aborted leases cleanly.
 */
export class RelayEngine {
  private readonly ds: DataSource;
  private readonly redis: Redis | undefined;
  private readonly signingService: SigningService;
  private readonly emailTransport: EmailTransport;
  private readonly hostLimiter: HostRateLimiter;
  private readonly maxConcurrency: number;
  private readonly pollIntervalMs: number;
  private readonly shutdownGraceMs: number;
  private readonly allowHttpLocalhost: boolean;
  private readonly nodeEnv: string;
  private readonly egressProxyUrl: string | undefined;
  private readonly databaseUrlForListen: string | undefined;
  private readonly postFn: (req: SsrfPostRequest) => Promise<{
    readonly statusCode: number;
    readonly durationMs: number;
    readonly pinnedAddress: string;
  }>;
  private readonly nowFn: () => Date;
  private readonly randomFn: (() => number) | undefined;

  readonly metrics: RelayMetrics = {
    fannedOutEvents: 0,
    ssePublished: 0,
    deliveriesSucceeded: 0,
    deliveriesRetried: 0,
    deliveriesFailed: 0,
    bodyTooLarge: 0,
    hostRateLimited: 0,
    pingsSucceeded: 0,
    pingsFailed: 0,
  };

  private running = false;
  private stopping = false;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private listenClient: PgClient | undefined;
  private readonly inflight = new Map<string, { controller: AbortController; promise: Promise<void> }>();

  constructor(options: RelayEngineOptions) {
    this.ds = options.dataSource;
    this.redis = options.redis;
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
    this.egressProxyUrl = options.egressProxyUrl;
    this.databaseUrlForListen = options.databaseUrlForListen;
    this.postFn = options.postFn ?? ssrfSafePost;
    this.nowFn = options.nowFn ?? (() => new Date());
    this.randomFn = options.randomFn;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopping = false;

    if (this.databaseUrlForListen !== undefined) {
      await this.startPgListener(this.databaseUrlForListen);
    }

    this.pollTimer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    this.pollTimer.unref();

    // Run one immediate pass on start
    void this.tick();
  }

  private async startPgListener(connectionString: string): Promise<void> {
    try {
      const client = new PgClient({ connectionString });
      await client.connect();
      client.on('notification', () => {
        if (!this.stopping) {
          void this.tick();
        }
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
   * Executes one fan-out + delivery claim cycle (also directly callable in deterministic tests).
   */
  async tick(): Promise<void> {
    if (this.stopping) return;
    await this.fanOutEvents();
    await this.dispatchDueDeliveries();
  }

  /**
   * Step 1: Claim unfanned events (`FOR UPDATE SKIP LOCKED`), insert `deliveries` rows,
   * mark `fanned_out_at`, and publish payment events to Redis SSE channels after commit.
   */
  async fanOutEvents(limit = 100): Promise<number> {
    const ssePayloads: Array<{ readonly digestHex: string; readonly payload: string }> = [];

    const count = await this.ds.transaction(async (mgr) => {
      const rows: Array<{
        seq: string;
        id: string;
        type: string;
        digest: Buffer | null;
        merchant_id: string | null;
        data: Record<string, unknown>;
      }> = await mgr.query(
        `
        SELECT seq::text AS seq, id, type, digest, merchant_id, data
        FROM events
        WHERE fanned_out_at IS NULL
        ORDER BY seq ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED
        `,
        [limit],
      );

      if (rows.length === 0) return 0;

      for (const ev of rows) {
        if (ev.digest !== null) {
          ssePayloads.push({
            digestHex: ev.digest.toString('hex'),
            payload: JSON.stringify({ seq: Number(ev.seq), id: ev.id, type: ev.type }),
          });
        }

        // `payment.state_changed` is SSE-only (no webhook deliveries)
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
              `
              SELECT id, envelope_version
              FROM webhook_endpoints
              WHERE id = $1 AND deleted_at IS NULL
              `,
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
          // Merchant registered endpoints (owner of payment)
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

            // Inline anonymous URL endpoint (if any)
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
          await mgr.query(
            `
            INSERT INTO deliveries (
              event_seq, endpoint_id, envelope_version, status, attempts, next_attempt_at, window_started_at
            )
            VALUES ($1, $2, $3, 'pending', 0, now(), now())
            ON CONFLICT (event_seq, endpoint_id) DO NOTHING
            `,
            [ev.seq, t.id, t.envelope_version],
          );
        }

        await mgr.query(`UPDATE events SET fanned_out_at = now() WHERE seq = $1`, [ev.seq]);
      }

      return rows.length;
    });

    this.metrics.fannedOutEvents += count;

    // Best-effort SSE publish after DB commit
    if (this.redis !== undefined && ssePayloads.length > 0) {
      for (const item of ssePayloads) {
        try {
          await this.redis.publish(`payment:${item.digestHex}`, item.payload);
          this.metrics.ssePublished += 1;
        } catch {
          // Losing Redis only drops live push; SSE clients reconnect and snapshot
        }
      }
    }

    return count;
  }

  /**
   * Step 2: Claim due deliveries respecting `maxConcurrency` (64) and `MAX_INFLIGHT_PER_ENDPOINT` (4),
   * and launch delivery tasks concurrently.
   */
  async dispatchDueDeliveries(): Promise<number> {
    if (this.stopping) return 0;
    const availableSlots = this.maxConcurrency - this.inflight.size;
    if (availableSlots <= 0) return 0;

    const claimed = await this.claimDueDeliveries(availableSlots);
    for (const row of claimed) {
      const controller = new AbortController();
      const promise = this.executeDelivery(row, controller.signal).finally(() => {
        this.inflight.delete(row.delivery_id);
      });
      this.inflight.set(row.delivery_id, { controller, promise });
    }
    return claimed.length;
  }

  /** Awaits all currently dispatched delivery tasks (useful in tests & graceful drain). */
  async waitForInflight(): Promise<void> {
    const results = await Promise.allSettled([...this.inflight.values()].map((entry) => entry.promise));
    for (const r of results) {
      if (r.status === 'rejected') {
        throw r.reason;
      }
    }
  }

  private async claimDueDeliveries(limit: number): Promise<ClaimedDeliveryRow[]> {
    return this.ds.transaction(async (mgr) => {
      const raw: unknown = await mgr.query(
        `
        WITH active_counts AS (
          SELECT endpoint_id, COUNT(*)::int AS cnt
          FROM deliveries
          WHERE status = 'in_flight' AND lease_until >= now()
          GROUP BY endpoint_id
        ),
        candidates AS (
          SELECT d.id, d.endpoint_id, d.next_attempt_at,
                 ROW_NUMBER() OVER (PARTITION BY d.endpoint_id ORDER BY d.next_attempt_at ASC, d.id ASC) AS rn,
                 COALESCE(ac.cnt, 0) AS current_inflight
          FROM deliveries d
          LEFT JOIN active_counts ac ON ac.endpoint_id = d.endpoint_id
          WHERE (
            (d.status = 'pending' AND d.next_attempt_at <= now())
            OR (d.status = 'in_flight' AND d.lease_until < now())
          )
        ),
        picked AS (
          SELECT id
          FROM candidates
          WHERE current_inflight + rn <= $1
          ORDER BY next_attempt_at ASC, id ASC
          LIMIT $2
        ),
        locked AS (
          SELECT d.id
          FROM deliveries d
          INNER JOIN picked p ON p.id = d.id
          WHERE (
            (d.status = 'pending' AND d.next_attempt_at <= now())
            OR (d.status = 'in_flight' AND d.lease_until < now())
          )
          FOR UPDATE OF d SKIP LOCKED
        )
        UPDATE deliveries d
        SET status = 'in_flight',
            lease_until = now() + ($3 || ' seconds')::interval,
            updated_at = now()
        FROM locked
        WHERE d.id = locked.id
        RETURNING
          d.id AS delivery_id,
          d.event_seq::text AS event_seq,
          d.endpoint_id,
          d.envelope_version,
          d.attempts,
          d.window_started_at
        `,
        [MAX_INFLIGHT_PER_ENDPOINT, limit, String(DELIVERY_LEASE_SECONDS)],
      );
      return unwrapReturningRows<ClaimedDeliveryRow>(raw);
    });
  }

  private async executeDelivery(row: ClaimedDeliveryRow, signal: AbortSignal): Promise<void> {
    const event = await this.ds.getRepository(EventEntity).findOneBy({ seq: row.event_seq });
    const endpoint = await this.ds
      .getRepository(WebhookEndpointEntity)
      .findOneBy({ id: row.endpoint_id });

    if (event === null || endpoint === null || endpoint.deletedAt !== null) {
      await this.ds.query(
        `UPDATE deliveries SET status = 'cancelled', lease_until = NULL, updated_at = now() WHERE id = $1`,
        [row.delivery_id],
      );
      return;
    }

    const isPing = event.type === 'webhook.ping';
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
        await this.ds.query(
          `
          UPDATE deliveries
          SET status = 'failed', last_error = 'body_too_large', lease_until = NULL, updated_at = now()
          WHERE id = $1
          `,
          [row.delivery_id],
        );
        return;
      }
      throw err;
    }

    // 2. Per-host rate limit (10 req/s burst 20 via Redis Lua; waits rather than failing)
    let targetHost: string;
    try {
      targetHost = new URL(targetUrl).hostname;
    } catch {
      await this.recordDeliveryFailure({
        row,
        event,
        endpoint,
        isPing,
        statusCode: null,
        durationMs: 0,
        errorCode: 'invalid_url',
        signerAddress: null,
      });
      return;
    }

    const allowed = await this.hostLimiter.tryConsume(targetHost);
    if (!allowed) {
      this.metrics.hostRateLimited += 1;
      await this.ds.query(
        `
        UPDATE deliveries
        SET status = 'pending',
            next_attempt_at = now() + interval '200 milliseconds',
            lease_until = NULL,
            updated_at = now()
        WHERE id = $1
        `,
        [row.delivery_id],
      );
      return;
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
        signal,
        allowHttpLocalhost: this.allowHttpLocalhost,
        nodeEnv: this.nodeEnv,
        ...(this.egressProxyUrl !== undefined ? { egressProxyUrl: this.egressProxyUrl } : {}),
      });

      if (resp.statusCode >= 200 && resp.statusCode < 300) {
        await this.recordDeliverySuccess({
          row,
          event,
          endpoint,
          isPing,
          statusCode: resp.statusCode,
          durationMs: resp.durationMs,
          signerAddress: primarySigner,
        });
      } else {
        await this.recordDeliveryFailure({
          row,
          event,
          endpoint,
          isPing,
          statusCode: resp.statusCode,
          durationMs: resp.durationMs,
          errorCode: `http_${String(resp.statusCode)}`,
          signerAddress: primarySigner,
        });
      }
    } catch (err) {
      // If aborted due to graceful SIGTERM shutdown, release lease back to pending (`D-173`)
      if (this.stopping && signal.aborted) {
        await this.ds.query(
          `
          UPDATE deliveries
          SET status = 'pending', lease_until = NULL, updated_at = now()
          WHERE id = $1 AND status = 'in_flight'
          `,
          [row.delivery_id],
        );
        return;
      }

      const durationMs = Math.max(0, Date.now() - startMs);
      const errorCode =
        err instanceof SsrfHttpError
          ? err.code
          : err instanceof Error
            ? err.name.toLowerCase()
            : 'network_error';

      await this.recordDeliveryFailure({
        row,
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
    readonly row: ClaimedDeliveryRow;
    readonly event: EventEntity;
    readonly endpoint: WebhookEndpointEntity;
    readonly isPing: boolean;
    readonly statusCode: number;
    readonly durationMs: number;
    readonly signerAddress: string | null;
  }): Promise<void> {
    const attemptNum = params.row.attempts + 1;
    const now = this.nowFn();

    await this.ds.transaction(async (mgr) => {
      await mgr.getRepository(DeliveryAttemptEntity).save({
        deliveryId: params.row.delivery_id,
        attempt: attemptNum,
        at: now,
        statusCode: params.statusCode,
        durationMs: params.durationMs,
        error: null,
        signerAddress: params.signerAddress,
      });

      await mgr.query(
        `
        UPDATE deliveries
        SET status = 'delivered',
            attempts = $2,
            last_status_code = $4,
            last_error = NULL,
            lease_until = NULL,
            updated_at = $3
        WHERE id = $1
        `,
        [params.row.delivery_id, attemptNum, now, params.statusCode],
      );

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
        // Any 2xx restores failing endpoint health immediately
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
    readonly row: ClaimedDeliveryRow;
    readonly event: EventEntity;
    readonly endpoint: WebhookEndpointEntity;
    readonly isPing: boolean;
    readonly statusCode: number | null;
    readonly durationMs: number;
    readonly errorCode: string;
    readonly signerAddress: string | null;
  }): Promise<void> {
    const attemptNum = params.row.attempts + 1;
    const now = this.nowFn();
    const windowStartedAt =
      params.row.window_started_at instanceof Date
        ? params.row.window_started_at
        : new Date(params.row.window_started_at);

    const ownerEmailTemplate = await this.ds.transaction(
      async (mgr): Promise<'endpoint_failing' | 'endpoint_disabled' | null> => {
        let emailTpl: 'endpoint_failing' | 'endpoint_disabled' | null = null;
        await mgr.getRepository(DeliveryAttemptEntity).save({
          deliveryId: params.row.delivery_id,
          attempt: attemptNum,
          at: now,
          statusCode: params.statusCode,
          durationMs: params.durationMs,
          error: params.errorCode,
          signerAddress: params.signerAddress,
        });

        if (params.isPing) {
          await mgr.query(
            `
            UPDATE deliveries
            SET status = 'failed',
                attempts = $2,
                last_status_code = $4,
                last_error = $5,
                lease_until = NULL,
                updated_at = $3
            WHERE id = $1
            `,
            [params.row.delivery_id, attemptNum, now, params.statusCode, params.errorCode],
          );
          return null;
        }

        // Count attempts made since `window_started_at` so resend resets backoff to n = 1 (`WH-02`)
        const winCountRows: Array<{ cnt: string }> = await mgr.query(
          `
          SELECT COUNT(*)::text AS cnt
          FROM delivery_attempts
          WHERE delivery_id = $1 AND at >= $2
          `,
          [params.row.delivery_id, windowStartedAt],
        );
        const attemptsInWindow = Math.max(1, Number(winCountRows[0]?.cnt ?? '1'));

        const next = computeNextAttempt({
          attemptsInWindow,
          windowStartedAt,
          now,
          ...(this.randomFn !== undefined ? { randomFn: this.randomFn } : {}),
        });

        if (next.exhausted) {
          await mgr.query(
            `
            UPDATE deliveries
            SET status = 'failed',
                attempts = $2,
                last_status_code = $4,
                last_error = $5,
                lease_until = NULL,
                updated_at = $3
            WHERE id = $1
            `,
            [params.row.delivery_id, attemptNum, now, params.statusCode, params.errorCode],
          );
        } else {
          await mgr.query(
            `
            UPDATE deliveries
            SET status = 'pending',
                attempts = $2,
                next_attempt_at = $4,
                last_status_code = $5,
                last_error = $6,
                lease_until = NULL,
                updated_at = $3
            WHERE id = $1
            `,
            [
              params.row.delivery_id,
              attemptNum,
              now,
              next.nextAttemptAt,
              params.statusCode,
              params.errorCode,
            ],
          );
        }

        // Endpoint health tracking (registered merchant endpoints only; never inline anonymous URLs)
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
              await mgr.query(
                `UPDATE deliveries SET status = 'cancelled', updated_at = $2 WHERE endpoint_id = $1 AND status = 'pending'`,
                [freshEp.id, now],
              );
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
    } else {
      const updated = await this.ds
        .getRepository(DeliveryEntity)
        .findOneBy({ id: params.row.delivery_id });
      if (updated?.status === 'failed') {
        this.metrics.deliveriesFailed += 1;
      } else {
        this.metrics.deliveriesRetried += 1;
      }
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
  }

  private async publishPingOutcome(
    eventId: string,
    outcome: { readonly ok: boolean; readonly status_code?: number; readonly error?: string },
  ): Promise<void> {
    if (this.redis === undefined) return;
    const channel = `webhook:ping:${eventId}`;
    const payload = JSON.stringify(outcome);
    try {
      await this.redis.set(channel, payload, 'EX', 60);
      await this.redis.publish(channel, payload);
    } catch {
      // Non-fatal
    }
  }

  /**
   * Graceful SIGTERM shutdown inside Cloud Run's 10s window (`WH-02`, `D-173`):
   * stops claiming new work, waits up to `shutdownGraceMs` (default 7.5s), aborts stragglers
   * via `AbortController`, releases their leases back to `pending`, and closes PG listener.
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

    if (this.inflight.size > 0) {
      const graceTimer = setTimeout(() => {
        for (const entry of this.inflight.values()) {
          entry.controller.abort(new SsrfHttpError('timeout', 'Relay SIGTERM shutdown abort'));
        }
      }, this.shutdownGraceMs);

      try {
        await Promise.allSettled([...this.inflight.values()].map((entry) => entry.promise));
      } finally {
        clearTimeout(graceTimer);
      }
    }
  }
}
