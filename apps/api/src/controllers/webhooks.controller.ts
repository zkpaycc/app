import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  PaymentEntity,
  WebhookDeliveryEntity,
  WebhookEndpointEntity,
  getOwnerEndpoint,
  getOwnerEvent,
  getOwnerPaymentByDigest,
  listOwnerEndpoints,
  listOwnerEvents,
} from '@app/db';
import {
  API_ERROR_CODES,
  ApiDomainError,
  KNOWN_EVENT_TYPES,
  formatUtcSeconds,
  generateEventId,
  renderEvent,
} from '@app/domain';
import { SsrfHttpError, validateAndResolveWebhookUrl } from '@app/http';
import { decodeId, digest as computeDigest, encodeId } from '@zkpay/core';
import type { Response } from 'express';
import type { Redis } from 'ioredis';
import { AuthService } from '../auth/auth.service.js';
import { Owner, Scopes, requireOwnerScope } from '../auth/decorators.js';
import { bestEffort } from '../common/best-effort.js';
import type { ZkpayRequest } from '../common/http.types.js';
import { CreateWebhookEndpointRequestDto } from '../openapi/dto.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';

const KNOWN_EVENT_SET = new Set<string>(KNOWN_EVENT_TYPES);
const PING_WAIT_TIMEOUT_MS = 5_000;
const PING_POLL_LIMIT_MS = 500;
const PING_POLL_INTERVAL_MS = 50;
const RESEND_LIMIT_PER_HOUR = 60;

interface PingOutcomeMessage {
  readonly ok: boolean;
  readonly status_code?: number;
  readonly error?: string;
}

function parsePingOutcome(payload: string): PingOutcomeMessage | null {
  try {
    return JSON.parse(payload) as PingOutcomeMessage;
  } catch {
    return null;
  }
}

function parsePaymentIdFilter(input: string): Buffer {
  try {
    const decoded = decodeId(input);
    return Buffer.from(computeDigest(decoded.payload));
  } catch {
    throw new ApiDomainError(
      400,
      API_ERROR_CODES.invalidKey,
      'Invalid payment ID. Must be a canonical bech32m payment ID (zkpay1...).',
      { param: 'payment' },
    );
  }
}

@ApiTags('Webhooks & Events')
@Controller('v2')
export class WebhooksController {
  constructor(
    @Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService,
    private readonly authService: AuthService,
  ) {}

  private async validateEndpointUrl(url: string): Promise<void> {
    try {
      await validateAndResolveWebhookUrl(url, {
        allowHttpLocalhost: this.runtime.allowHttpWebhookLocalhost,
        nodeEnv: this.runtime.config.NODE_ENV,
      });
    } catch (err) {
      if (err instanceof SsrfHttpError) {
        throw new ApiDomainError(
          422,
          API_ERROR_CODES.webhookUrlNotAllowed,
          'Webhook URL failed SSRF safety validation.',
          { param: 'url' },
        );
      }
      throw err;
    }
  }

  private validateEventTypes(raw: unknown): string[] | null {
    if (raw === undefined || raw === null) return null;
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'types must be a non-empty array of known event types or null.',
        { param: 'types' },
      );
    }
    const unique = new Set<string>();
    for (const item of raw) {
      if (typeof item !== 'string' || !KNOWN_EVENT_SET.has(item)) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          `Unknown event type "${String(item)}".`,
          { param: 'types' },
        );
      }
      if (unique.has(item)) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          `Duplicate event type "${item}".`,
          { param: 'types' },
        );
      }
      unique.add(item);
    }
    return [...unique].sort();
  }

  /**
   * Waits up to `waitMs` for `relay` to sign and deliver the enqueued `webhook.ping` event
   * and report its outcome on Redis channel `webhook:ping:<eventId>` (`D-167`, `WH-05`).
   * `apps/api` holds ZERO Cloud KMS IAM permissions and never signs webhooks itself.
   */
  private async waitForRelayPing(
    eventId: string,
    waitMs = PING_WAIT_TIMEOUT_MS,
  ): Promise<PingOutcomeMessage | null> {
    const channel = `webhook:ping:${eventId}`;
    const subscriber = this.runtime.subscriberRedis;
    return subscriber === undefined
      ? this.pollPingOutcome(channel, Math.min(waitMs, PING_POLL_LIMIT_MS))
      : this.subscribeToPingOutcome(subscriber, channel, waitMs);
  }

  private async pollPingOutcome(
    channel: string,
    waitMs: number,
  ): Promise<PingOutcomeMessage | null> {
    const deadline = Date.now() + waitMs;
    do {
      const outcome = await this.readPingOutcome(channel);
      if (outcome !== null) return outcome;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, PING_POLL_INTERVAL_MS);
      });
    } while (Date.now() < deadline);
    return null;
  }

  /** Reads the stored outcome after subscribing, so one published before that is not missed. */
  private async subscribeToPingOutcome(
    subscriber: Redis,
    channel: string,
    waitMs: number,
  ): Promise<PingOutcomeMessage | null> {
    const listening = new AbortController();
    const published = new Promise<PingOutcomeMessage | null>((resolve) => {
      const onMessage = (receivedChannel: string, payload: string): void => {
        if (receivedChannel === channel) resolve(parsePingOutcome(payload));
      };
      const timer = setTimeout(resolve, waitMs, null);
      subscriber.on('message', onMessage);
      listening.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        subscriber.off('message', onMessage);
      });
    });
    const stored = subscriber.subscribe(channel).then(
      async () => (await this.readPingOutcome(channel)) ?? published,
      () => null,
    );
    try {
      return await Promise.race([stored, published]);
    } finally {
      listening.abort();
      await bestEffort('unsubscribe_ping_channel', () => subscriber.unsubscribe(channel));
    }
  }

  private async readPingOutcome(channel: string): Promise<PingOutcomeMessage | null> {
    const stored = await this.runtime.redis.get(channel).catch(() => null);
    return stored === null ? null : parsePingOutcome(stored);
  }

  private formatEndpoint(e: WebhookEndpointEntity) {
    return {
      id: e.id,
      url: e.url,
      pending_url: e.pendingUrl,
      envelope_version: e.envelopeVersion,
      status: e.status,
      types: e.types,
      failing_since: e.failingSince !== null ? formatUtcSeconds(e.failingSince) : null,
      disabled_at: e.disabledAt !== null ? formatUtcSeconds(e.disabledAt) : null,
      created_at: formatUtcSeconds(e.createdAt),
      updated_at: formatUtcSeconds(e.updatedAt),
    };
  }

  @Owner('owner')
  @Post('webhook-endpoints')
  @ApiOperation({
    summary: 'Register a merchant webhook endpoint (verifies via relay-dispatched webhook.ping)',
  })
  @ApiBody({ type: CreateWebhookEndpointRequestDto })
  async createEndpoint(
    @Req() req: ZkpayRequest,
    @Res({ passthrough: true }) res: Response,
    @Body() body: Record<string, unknown>,
  ) {
    const scope = requireOwnerScope(req);
    const url = typeof body['url'] === 'string' ? body['url'].trim() : '';
    const types = this.validateEventTypes(body['types']);
    const envelopeVersion =
      body['envelope_version'] !== undefined ? Number(body['envelope_version']) : 2;
    if (envelopeVersion !== 2) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.invalidEnvelopeVersion,
        'Only envelope_version 2 is supported at launch.',
        { param: 'envelope_version' },
      );
    }

    await this.validateEndpointUrl(url);

    const actionParams: Record<string, unknown> = { url };
    if (types !== null) actionParams['types'] = types;
    if (body['envelope_version'] !== undefined) actionParams['envelope_version'] = envelopeVersion;

    const actionPayload = await this.authService.verifyAndConsumeAction(
      req,
      'webhook_endpoint.create',
      actionParams,
    );

    const { endpoint, eventId } = await this.runtime.dataSource.transaction(async (mgr) => {
      await this.authService.recordActionSignature(mgr, actionPayload);
      const ep = await mgr.getRepository(WebhookEndpointEntity).save({
        merchantId: scope.merchantId,
        paymentDigest: null,
        url,
        envelopeVersion: 2,
        status: 'verifying',
        types,
      });

      const evtId = generateEventId();
      await mgr.query(
        `
        INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
        VALUES ($1, 'webhook.ping', NULL, $2, $3::jsonb, $4)
        `,
        [
          evtId,
          scope.merchantId,
          JSON.stringify({ merchant_id: scope.merchantId, endpoint_id: ep.id }),
          `webhook.ping:${evtId}`,
        ],
      );
      await mgr.query(`NOTIFY zkpay_events`);
      return { endpoint: ep, eventId: evtId };
    });

    const outcome = await this.waitForRelayPing(eventId);
    if (outcome !== null && !outcome.ok) {
      // Revert unverified endpoint row so unreachable URLs are never saved (`WH-05`)
      await this.runtime.dataSource.query(
        `UPDATE webhook_endpoints SET deleted_at = now(), status = 'disabled' WHERE id = $1 AND status = 'verifying'`,
        [endpoint.id],
      );
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.endpointUnreachable,
        'Webhook endpoint verification ping did not return a 2xx response.',
      );
    }

    const refreshed =
      (await getOwnerEndpoint(this.runtime.dataSource.manager, scope, endpoint.id)) ?? endpoint;

    await this.runtime.sendOwnerEmailBestEffort({
      merchantId: scope.merchantId,
      template: 'endpoint_created',
      vars: { endpoint_id: refreshed.id, url: refreshed.url },
    });

    const httpStatus = outcome?.ok === true || refreshed.status === 'active' ? 201 : 202;
    res.status(httpStatus);
    return this.formatEndpoint(refreshed);
  }

  @Owner('owner', 'staff')
  @Get('webhook-endpoints')
  @ApiOperation({ summary: 'List active/verifying/failing/disabled webhook endpoints' })
  async listEndpoints(@Req() req: ZkpayRequest) {
    const scope = requireOwnerScope(req);
    const rows = await listOwnerEndpoints(this.runtime.dataSource.manager, scope);
    return {
      data: rows.map((e) => this.formatEndpoint(e)),
      next_cursor: null,
    };
  }

  @Owner('owner')
  @Patch('webhook-endpoints/:id')
  @ApiOperation({ summary: 'Update endpoint URL, event types, or envelope version' })
  async patchEndpoint(
    @Req() req: ZkpayRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('id') endpointId: string,
    @Body() body: Record<string, unknown>,
  ) {
    const scope = requireOwnerScope(req);
    const endpoint = await getOwnerEndpoint(this.runtime.dataSource.manager, scope, endpointId);
    if (endpoint === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Webhook endpoint not found.');
    }

    const actionParams: Record<string, unknown> = { endpoint_id: endpointId };
    let newUrl: string | undefined;
    if (body['url'] !== undefined) {
      newUrl = typeof body['url'] === 'string' ? body['url'].trim() : '';
      await this.validateEndpointUrl(newUrl);
      actionParams['url'] = newUrl;
    }
    let hasTypes = false;
    let newTypes: string[] | null = endpoint.types;
    if (body['types'] !== undefined) {
      hasTypes = true;
      newTypes = this.validateEventTypes(body['types']);
      actionParams['types'] = newTypes;
    }
    if (body['envelope_version'] !== undefined) {
      const ver = Number(body['envelope_version']);
      if (ver !== 2 || ver < endpoint.envelopeVersion) {
        throw new ApiDomainError(
          422,
          API_ERROR_CODES.invalidEnvelopeVersion,
          'Invalid or downgraded envelope_version.',
          { param: 'envelope_version' },
        );
      }
      actionParams['envelope_version'] = ver;
    }

    const actionPayload = await this.authService.verifyAndConsumeAction(
      req,
      'webhook_endpoint.update',
      actionParams,
    );

    const urlChanged = newUrl !== undefined && newUrl !== endpoint.url;

    const pingEventId = await this.runtime.dataSource.transaction(async (mgr) => {
      await this.authService.recordActionSignature(mgr, actionPayload);
      if (hasTypes) endpoint.types = newTypes;
      if (urlChanged && newUrl !== undefined) {
        endpoint.pendingUrl = newUrl;
      }
      endpoint.updatedAt = new Date();
      await mgr.getRepository(WebhookEndpointEntity).save(endpoint);

      if (!urlChanged) return null;

      const evtId = generateEventId();
      await mgr.query(
        `
        INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
        VALUES ($1, 'webhook.ping', NULL, $2, $3::jsonb, $4)
        `,
        [
          evtId,
          scope.merchantId,
          JSON.stringify({ merchant_id: scope.merchantId, endpoint_id: endpoint.id }),
          `webhook.ping:${evtId}`,
        ],
      );
      await mgr.query(`NOTIFY zkpay_events`);
      return evtId;
    });

    if (pingEventId !== null) {
      const outcome = await this.waitForRelayPing(pingEventId);
      if (outcome !== null && !outcome.ok) {
        await this.runtime.dataSource.query(
          `UPDATE webhook_endpoints SET pending_url = NULL WHERE id = $1`,
          [endpoint.id],
        );
        throw new ApiDomainError(
          422,
          API_ERROR_CODES.endpointUnreachable,
          'New webhook URL failed verification ping.',
        );
      }
      const refreshed =
        (await getOwnerEndpoint(this.runtime.dataSource.manager, scope, endpoint.id)) ?? endpoint;
      await this.runtime.sendOwnerEmailBestEffort({
        merchantId: scope.merchantId,
        template: 'endpoint_changed',
        vars: { endpoint_id: refreshed.id },
      });
      res.status(outcome?.ok === true ? 200 : 202);
      return this.formatEndpoint(refreshed);
    }

    await this.runtime.sendOwnerEmailBestEffort({
      merchantId: scope.merchantId,
      template: 'endpoint_changed',
      vars: { endpoint_id: endpoint.id },
    });
    res.status(200);
    return this.formatEndpoint(endpoint);
  }

  @Owner('owner')
  @Post('webhook-endpoints/:id/enable')
  @ApiOperation({ summary: 'Re-enable a failing or disabled endpoint via relay verification ping' })
  async enableEndpoint(
    @Req() req: ZkpayRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('id') endpointId: string,
  ) {
    const scope = requireOwnerScope(req);
    const endpoint = await getOwnerEndpoint(this.runtime.dataSource.manager, scope, endpointId);
    if (endpoint === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Webhook endpoint not found.');
    }

    const actionPayload = await this.authService.verifyAndConsumeAction(
      req,
      'webhook_endpoint.enable',
      { endpoint_id: endpointId },
    );

    const eventId = await this.runtime.dataSource.transaction(async (mgr) => {
      await this.authService.recordActionSignature(mgr, actionPayload);
      endpoint.status = 'verifying';
      endpoint.updatedAt = new Date();
      await mgr.getRepository(WebhookEndpointEntity).save(endpoint);

      const evtId = generateEventId();
      await mgr.query(
        `
        INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
        VALUES ($1, 'webhook.ping', NULL, $2, $3::jsonb, $4)
        `,
        [
          evtId,
          scope.merchantId,
          JSON.stringify({ merchant_id: scope.merchantId, endpoint_id: endpoint.id }),
          `webhook.ping:${evtId}`,
        ],
      );
      await mgr.query(`NOTIFY zkpay_events`);
      return evtId;
    });

    const outcome = await this.waitForRelayPing(eventId);
    if (outcome !== null && !outcome.ok) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.endpointUnreachable,
        'Endpoint failed re-enable verification ping.',
      );
    }

    const refreshed =
      (await getOwnerEndpoint(this.runtime.dataSource.manager, scope, endpoint.id)) ?? endpoint;
    res.status(outcome?.ok === true ? 200 : 202);
    return this.formatEndpoint(refreshed);
  }

  @Owner('owner')
  @Delete('webhook-endpoints/:id')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Soft-delete a webhook endpoint and cancel pending deliveries (action signature in headers)',
  })
  async deleteEndpoint(
    @Req() req: ZkpayRequest,
    @Param('id') endpointId: string,
  ): Promise<void> {
    const scope = requireOwnerScope(req);
    const endpoint = await getOwnerEndpoint(this.runtime.dataSource.manager, scope, endpointId);
    if (endpoint === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Webhook endpoint not found.');
    }

    const actionPayload = await this.authService.verifyAndConsumeAction(
      req,
      'webhook_endpoint.delete',
      { endpoint_id: endpointId },
    );

    await this.runtime.dataSource.transaction(async (mgr) => {
      await this.authService.recordActionSignature(mgr, actionPayload);
      endpoint.deletedAt = new Date();
      endpoint.status = 'disabled';
      endpoint.updatedAt = new Date();
      await mgr.getRepository(WebhookEndpointEntity).save(endpoint);
    });

    await this.runtime.sendOwnerEmailBestEffort({
      merchantId: scope.merchantId,
      template: 'endpoint_deleted',
      vars: { endpoint_id: endpoint.id },
    });
  }

  @Owner('owner', 'staff')
  @Post('webhook-endpoints/:id/ping')
  @HttpCode(202)
  @ApiOperation({ summary: 'Send a test webhook.ping event through the relay outbox' })
  async sendTestPing(@Req() req: ZkpayRequest, @Param('id') endpointId: string) {
    const scope = requireOwnerScope(req);
    const endpoint = await getOwnerEndpoint(this.runtime.dataSource.manager, scope, endpointId);
    if (endpoint === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Webhook endpoint not found.');
    }

    const eventId = generateEventId();
    await this.runtime.dataSource.transaction(async (mgr) => {
      await mgr.query(
        `
        INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
        VALUES ($1, 'webhook.ping', NULL, $2, $3::jsonb, $4)
        `,
        [
          eventId,
          scope.merchantId,
          JSON.stringify({ merchant_id: scope.merchantId, endpoint_id: endpoint.id }),
          `webhook.ping:${eventId}`,
        ],
      );
      await mgr.query(`NOTIFY zkpay_events`);
    });

    return { event_id: eventId, endpoint_id: endpoint.id, status: 'queued' };
  }

  // ------------------------------------------------------------------
  // Event log & owner-only resend (`WH-05`)
  // ------------------------------------------------------------------

  @Owner('owner', 'staff')
  @Scopes('payments:read')
  @Get('events')
  @ApiOperation({ summary: 'List merchant events with delivery status (OwnerScope + D-175 isolated)' })
  @ApiQuery({ name: 'payment', required: false })
  @ApiQuery({ name: 'endpoint', required: false })
  @ApiQuery({ name: 'type', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  async listEvents(
    @Req() req: ZkpayRequest,
    @Query('payment') payment?: string,
    @Query('endpoint') endpoint?: string,
    @Query('type') type?: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
  ) {
    const scope = requireOwnerScope(req);
    if (payment !== undefined && endpoint !== undefined) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Specify at most one of "payment" or "endpoint".',
      );
    }

    let paymentDigest: Buffer | undefined;
    if (payment !== undefined && payment.length > 0) {
      paymentDigest = parsePaymentIdFilter(payment);
      const owned = await getOwnerPaymentByDigest(
        this.runtime.dataSource.manager,
        scope,
        paymentDigest,
      );
      if (owned === null) {
        throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Payment not found.');
      }
    }

    if (endpoint !== undefined && endpoint.length > 0) {
      const ep = await getOwnerEndpoint(this.runtime.dataSource.manager, scope, endpoint);
      if (ep === null) {
        throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Endpoint not found.');
      }
    }

    const limit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : 50;
    const { data: events, nextCursor } = await listOwnerEvents(
      this.runtime.dataSource.manager,
      scope,
      {
        ...(paymentDigest !== undefined ? { paymentDigest } : {}),
        ...(endpoint !== undefined && endpoint.length > 0 ? { endpointId: endpoint } : {}),
        ...(type !== undefined && type.length > 0 ? { type } : {}),
        limit: Number.isFinite(limit) ? limit : 50,
        ...(cursor !== undefined && cursor.length > 0 ? { cursor } : {}),
      },
    );

    const seqs = events.map((ev) => ev.seq);
    const attemptRows =
      seqs.length > 0
        ? await this.runtime.dataSource
            .getRepository(WebhookDeliveryEntity)
            .createQueryBuilder('wd')
            .innerJoin(
              WebhookEndpointEntity,
              'ep',
              'ep.id = wd.endpoint_id AND ep.merchant_id = :mid',
              { mid: scope.merchantId },
            )
            .where('wd.event_seq = ANY(:seqs::bigint[])', { seqs })
            .orderBy('wd.event_seq', 'ASC')
            .addOrderBy('wd.endpoint_id', 'ASC')
            .addOrderBy('wd.attempt', 'ASC')
            .getMany()
        : [];

    const byEventEndpoint = new Map<string, Map<string, WebhookDeliveryEntity[]>>();
    for (const row of attemptRows) {
      let epMap = byEventEndpoint.get(row.eventSeq);
      if (epMap === undefined) {
        epMap = new Map();
        byEventEndpoint.set(row.eventSeq, epMap);
      }
      const list = epMap.get(row.endpointId) ?? [];
      list.push(row);
      epMap.set(row.endpointId, list);
    }

    const eventDigests = events
      .map((ev) => ev.digest)
      .filter((d): d is Buffer => d !== null);
    const paymentIdByDigest = new Map<string, string>();
    if (eventDigests.length > 0) {
      const paymentRows = await this.runtime.dataSource
        .getRepository(PaymentEntity)
        .createQueryBuilder('p')
        .select(['p.digest', 'p.idBytes'])
        .where('p.digest = ANY(:digests)', { digests: eventDigests })
        .getMany();
      for (const p of paymentRows) {
        paymentIdByDigest.set(p.digest.toString('hex'), encodeId(p.idBytes));
      }
    }

    const out = events.map((ev) => {
      const epMap = byEventEndpoint.get(ev.seq);
      const deliveries =
        epMap !== undefined
          ? [...epMap.entries()].map(([endpointId, attempts]) => {
              const latest = attempts[attempts.length - 1];
              return {
                id: `${ev.seq}:${endpointId}`,
                endpoint_id: endpointId,
                envelope_version: 2,
                status: latest?.status === 'succeeded' ? 'delivered' : (latest?.status ?? 'pending'),
                attempt_count: attempts.length,
                last_status_code: latest?.statusCode ?? null,
                last_error: latest?.error ?? null,
              };
            })
          : [];
      return {
        id: ev.id,
        type: ev.type,
        created_at: formatUtcSeconds(ev.createdAt),
        payment: ev.digest !== null ? (paymentIdByDigest.get(ev.digest.toString('hex')) ?? null) : null,
        deliveries,
      };
    });

    return { data: out, next_cursor: nextCursor };
  }

  @Owner('owner', 'staff')
  @Scopes('payments:read')
  @Get('events/:id')
  @ApiOperation({ summary: 'Read one merchant event, exact rendered bodies, and all delivery attempts' })
  async getEvent(@Req() req: ZkpayRequest, @Param('id') eventId: string) {
    const scope = requireOwnerScope(req);
    const found = await getOwnerEvent(this.runtime.dataSource.manager, scope, eventId);
    if (found === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Event not found.');
    }

    const { event, deliveries } = found;
    let paymentId: string | null = null;
    if (event.digest !== null) {
      const pay = await this.runtime.dataSource
        .getRepository(PaymentEntity)
        .findOne({ select: { digest: true, idBytes: true }, where: { digest: event.digest } });
      if (pay !== null) {
        paymentId = encodeId(pay.idBytes);
      }
    }
    const bodies: Record<string, string> = {};
    const body2 = new TextDecoder().decode(
      renderEvent(
        {
          id: event.id,
          type: event.type,
          created_at: event.createdAt,
          data: event.data,
        },
        2,
      ),
    );
    bodies['2'] = body2;

    return {
      id: event.id,
      type: event.type,
      created_at: formatUtcSeconds(event.createdAt),
      payment: paymentId,
      bodies,
      deliveries: deliveries.map((d) => ({
        id: `${event.seq}:${d.endpointId}`,
        endpoint_id: d.endpointId,
        envelope_version: 2,
        status: d.status === 'succeeded' ? 'delivered' : d.status,
        attempt_count: d.attemptsCount,
        last_status_code: d.lastStatusCode,
        last_error: d.lastError,
        attempts: d.attempts.map((a) => ({
          attempt: a.attempt,
          at: formatUtcSeconds(a.createdAt),
          status_code: a.statusCode,
          duration_ms: a.durationMs,
          error: a.error,
          signer_address: a.signerAddress,
        })),
      })),
    };
  }

  @Owner('owner')
  @Post('events/:id/resend')
  @HttpCode(202)
  @ApiOperation({ summary: 'Resend an event with a fresh 72h BullMQ delivery window (owner session only)' })
  async resendEvent(
    @Req() req: ZkpayRequest,
    @Param('id') eventId: string,
    @Body() body: Record<string, unknown>,
  ) {
    const scope = requireOwnerScope(req);
    const found = await getOwnerEvent(this.runtime.dataSource.manager, scope, eventId);
    if (found === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Event not found.');
    }

    const now = new Date();
    const hourKey = `${String(now.getUTCFullYear())}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}${String(now.getUTCHours()).padStart(2, '0')}`;
    await this.runtime.enforceRateLimit({
      key: `resend:${scope.merchantId}:${hourKey}`,
      limit: RESEND_LIMIT_PER_HOUR,
      windowSeconds: 3_600,
      failClosed: true,
    });

    const requestedEndpointId =
      typeof body['endpoint_id'] === 'string' && body['endpoint_id'].length > 0
        ? body['endpoint_id']
        : undefined;

    const candidateEndpointIds =
      requestedEndpointId !== undefined
        ? [requestedEndpointId]
        : found.deliveries.length > 0
          ? found.deliveries.map((d) => d.endpointId)
          : (await listOwnerEndpoints(this.runtime.dataSource.manager, scope)).map((e) => e.id);

    if (candidateEndpointIds.length === 0) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Delivery not found for this event.');
    }

    const toEnqueue: WebhookEndpointEntity[] = [];
    let sawInProgress = false;
    let sawInactive = false;

    for (const epId of candidateEndpointIds) {
      const ep = await getOwnerEndpoint(this.runtime.dataSource.manager, scope, epId);
      if (ep === null || ep.status === 'disabled') {
        sawInactive = true;
        if (requestedEndpointId !== undefined) {
          throw new ApiDomainError(
            409,
            API_ERROR_CODES.endpointInactive,
            'Endpoint is disabled or deleted; re-enable it before resending.',
          );
        }
        continue;
      }
      const existingSummary = found.deliveries.find((d) => d.endpointId === epId);
      if (existingSummary !== undefined && existingSummary.status === 'retrying') {
        sawInProgress = true;
        if (requestedEndpointId !== undefined) {
          throw new ApiDomainError(
            409,
            API_ERROR_CODES.deliveryInProgress,
            'Delivery is already retrying in queue.',
          );
        }
        continue;
      }
      toEnqueue.push(ep);
    }

    if (toEnqueue.length === 0) {
      if (sawInProgress) {
        throw new ApiDomainError(
          409,
          API_ERROR_CODES.deliveryInProgress,
          'Delivery is already retrying in queue.',
        );
      }
      if (sawInactive) {
        throw new ApiDomainError(
          409,
          API_ERROR_CODES.endpointInactive,
          'All endpoints for this event are inactive or deleted.',
        );
      }
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'No eligible deliveries to resend.');
    }

    const nowMs = now.getTime();
    const queue = this.runtime.getWebhookQueue();
    const enqueuedIds: string[] = [];
    for (const ep of toEnqueue) {
      const jobId = `wh_${found.event.seq}_${ep.id}_r_${String(nowMs)}`;
      await queue.add(
        'deliver',
        {
          eventSeq: found.event.seq,
          eventId: found.event.id,
          endpointId: ep.id,
          envelopeVersion: ep.envelopeVersion,
          windowStartedAtMs: nowMs,
        },
        {
          jobId,
          attempts: 64,
          backoff: { type: 'zkpay_webhook' },
          removeOnComplete: { count: 1_000, age: 3_600 },
          removeOnFail: { count: 5_000, age: 7 * 86_400 },
        },
      );
      enqueuedIds.push(jobId);
    }

    return { deliveries: enqueuedIds };
  }
}
