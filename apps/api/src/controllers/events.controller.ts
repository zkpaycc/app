import {
  findOwnerEvent,
  getOwnerEvent,
  getOwnerPaymentByDigest,
  listOwnerEvents,
  type EventEntity,
  type OwnerScope,
} from '@app/db';
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '#openapi-decorators';
import { CurrentScope, Owner, Scopes } from '../auth/decorators.js';
import { invalidRequest } from '../common/input.js';
import { NOT_OF_THIS_LIST } from '../common/page-cursor.js';
import { notFound } from '../common/refusals.js';
import { EventDetailDto, EventListDto, ResentEventDto } from '../openapi/events.dto.js';
import { EVENT } from '../openapi/examples.dto.js';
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
  @ApiOperation({
    summary: 'List events',
    description: 'Returns your events, newest first, each with the status of its deliveries.',
  })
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
    summary: 'Get an event',
    description:
      'Returns the event with the exact body that zkpay signed and the delivery attempts for each endpoint.',
  })
  @ApiParam({
    name: 'id',
    description: 'The id of the event, which starts with `evt_`.',
    schema: { type: 'string', example: EVENT.id },
  })
  @ApiResponse({ status: 200, type: EventDetailDto })
  async getEvent(
    @CurrentScope() scope: OwnerScope,
    @Param('id') id: string,
  ): Promise<EventDetailDto> {
    const found = await getOwnerEvent(this.runtime.dataSource.manager, scope, id);
    if (found === null) throw notFound('Event');
    return showEventDetail(found);
  }

  @Owner('owner')
  @Post(':id/resend')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Resend an event',
    description:
      'Sends an event again. Its deliveries start over, each with up to 20 attempts over about 7.6 hours, or one attempt if the endpoint is `failing`. If they are all still being tried, the request fails with `delivery_in_progress`. You can do this 60 times an hour.',
  })
  @ApiParam({
    name: 'id',
    description: 'The id of the event, which starts with `evt_`.',
    schema: { type: 'string', example: EVENT.id },
  })
  @ApiResponse({ status: 202, type: ResentEventDto })
  async resendEvent(
    @CurrentScope() scope: OwnerScope,
    @Param('id') id: string,
    @Body({ schema: resendEventBody })
    { endpoint_id: endpointId }: z.output<typeof resendEventBody>,
  ): Promise<ResentEventDto> {
    const { dataSource } = this.runtime;
    const event = await findOwnerEvent(dataSource.manager, scope, id);
    if (event === null) throw notFound('Event');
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
