import {
  findOwnerEvent,
  getOwnerEvent,
  getOwnerPaymentByDigest,
  listOwnerAttempts,
  listOwnerEvents,
  type EventEntity,
  type OwnerEvent,
  type OwnerScope,
} from '@app/db';
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ApiOperation, ApiResponse, ApiTags } from '#openapi-decorators';
import { CurrentScope, Owner, Scopes } from '../auth/decorators.js';
import { invalidRequest } from '../common/input.js';
import { NOT_OF_THIS_LIST } from '../common/page-cursor.js';
import { notFound } from '../common/refusals.js';
import { EventDetailDto, EventListDto, ResentEventDto } from '../openapi/events.dto.js';
import { digestOfPaymentId } from '../payments/payment-id.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { eventCursor, listEventsQuery, resendEventBody } from '../schemas/events.js';
import { findEndpoint } from '../webhooks/find-endpoint.js';
import { chooseEndpoints, sendAgain } from '../webhooks/resend.js';
import { deliveryId, showEvent, showEventDetail } from '../webhooks/show.js';

const RESENDS_PER_HOUR = 60;

@ApiTags('Events')
@Controller('v2/events')
export class EventsController {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  @Owner('owner', 'staff')
  @Scopes('payments:read')
  @Get()
  @ApiOperation({ summary: 'List your events with their delivery status' })
  @ApiResponse({ status: 200, type: EventListDto })
  async listEvents(
    @CurrentScope() scope: OwnerScope,
    @Query({ schema: listEventsQuery }) query: z.output<typeof listEventsQuery>,
  ): Promise<EventListDto> {
    const { payment, endpoint: endpointId, type, livemode, limit, cursor } = query;
    const paymentDigest =
      payment === undefined ? undefined : await this.findPayment(payment, scope);
    if (endpointId !== undefined) await findEndpoint(endpointId, scope, this.runtime, 'endpoint');
    const after = cursor === undefined ? undefined : await this.findEndOfLastPage(cursor, scope);
    const { rows, next } = await listOwnerEvents(
      this.runtime.dataSource.manager,
      scope,
      { paymentDigest, endpointId, type, livemode },
      { limit, after },
    );
    return {
      data: rows.map(showEvent),
      next_cursor: next === null ? null : z.encode(eventCursor, next.id),
    };
  }

  @Owner('owner', 'staff')
  @Scopes('payments:read')
  @Get(':id')
  @ApiOperation({
    summary: 'Read one event, with the exact bodies we sent and every delivery attempt',
  })
  @ApiResponse({ status: 200, type: EventDetailDto })
  async getEvent(
    @CurrentScope() scope: OwnerScope,
    @Param('id') id: string,
  ): Promise<EventDetailDto> {
    const found = await this.findEvent(id, scope);
    const { manager } = this.runtime.dataSource;
    return showEventDetail(found, await listOwnerAttempts(manager, scope, found.event.seq));
  }

  @Owner('owner')
  @Post(':id/resend')
  @HttpCode(202)
  @ApiOperation({ summary: 'Send an event again, with another 72 hours of retries' })
  @ApiResponse({ status: 202, type: ResentEventDto })
  async resendEvent(
    @CurrentScope() scope: OwnerScope,
    @Param('id') id: string,
    @Body({ schema: resendEventBody })
    { endpoint_id: endpointId }: z.output<typeof resendEventBody>,
  ): Promise<ResentEventDto> {
    const { dataSource } = this.runtime;
    const { event } = await this.findEvent(id, scope);
    const resend = { eventSeq: event.seq, endpointId };
    await chooseEndpoints(dataSource.manager, scope, resend);
    await this.runtime.enforceRateLimit({
      key: `resend:${scope.merchantId}`,
      limit: RESENDS_PER_HOUR,
      windowSeconds: 3_600,
      failClosed: true,
    });
    const began = await sendAgain(dataSource, scope, resend);
    return { deliveries: began.map((delivery) => deliveryId(event, delivery.endpointId)) };
  }

  private async findEvent(id: string, scope: OwnerScope): Promise<OwnerEvent> {
    const found = await getOwnerEvent(this.runtime.dataSource.manager, scope, id);
    if (found === null) throw notFound('Event');
    return found;
  }

  private async findEndOfLastPage(eventId: string, scope: OwnerScope): Promise<EventEntity> {
    const event = await findOwnerEvent(this.runtime.dataSource.manager, scope, eventId);
    if (event === null) throw invalidRequest(`cursor ${NOT_OF_THIS_LIST}.`, 'cursor');
    return event;
  }

  private async findPayment(id: string, scope: OwnerScope): Promise<Buffer> {
    const digest = digestOfPaymentId(id, 'payment');
    const payment = await getOwnerPaymentByDigest(this.runtime.dataSource.manager, scope, digest);
    if (payment === null) throw notFound('Payment', 'payment');
    return digest;
  }
}
