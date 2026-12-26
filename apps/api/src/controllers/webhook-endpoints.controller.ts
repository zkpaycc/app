import {
  deleteOwnerEndpoint,
  deleteUnverifiedEndpoint,
  insertMerchantAction,
  insertOwnerEndpoint,
  listOwnerEndpoints,
  openPing,
  pingOwnerEndpoint,
  updateOwnerEndpoint,
  type OwnerScope,
} from '@app/db';
import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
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
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import type { z } from 'zod';
import { ApiOperation, ApiResponse, ApiTags } from '#openapi-decorators';
import { ActionSignatureHeaders, CurrentScope, Owner } from '../auth/decorators.js';
import { OwnerActionsService } from '../auth/owner-actions.service.js';
import type { ZkpayRequest } from '../common/http.types.js';
import { notFound } from '../common/refusals.js';
import {
  TestPingDto,
  WebhookEndpointDto,
  WebhookEndpointListDto,
} from '../openapi/webhook-endpoints.dto.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { uuid } from '../schemas/text.js';
import {
  changeWebhookEndpointBody,
  createWebhookEndpointBody,
} from '../schemas/webhook-endpoints.js';
import { findEndpoint } from '../webhooks/find-endpoint.js';
import { waitForPing } from '../webhooks/ping.js';
import { showEndpoint } from '../webhooks/show.js';
import { assertWebhookUrlAllowed } from '../webhooks/webhook-url.js';

const NO_ANSWER_YET = 'The URL has not answered the ping yet. Read the endpoint again to see if it did';

@ApiTags('Webhooks')
@Controller('v2/webhook-endpoints')
export class WebhookEndpointsController {
  constructor(
    @Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService,
    private readonly ownerActions: OwnerActionsService,
  ) {}

  @Owner('owner')
  @Post()
  @ApiOperation({
    summary: 'Register a webhook endpoint. zkpay verifies it with a signed webhook.ping',
  })
  @ApiResponse({ status: 201, type: WebhookEndpointDto })
  @ApiResponse({ status: 202, type: WebhookEndpointDto, description: NO_ANSWER_YET })
  async createEndpoint(
    @Req() req: ZkpayRequest,
    @Res({ passthrough: true }) res: Response,
    @CurrentScope() scope: OwnerScope,
    @Body({ schema: createWebhookEndpointBody })
    { url, types }: z.output<typeof createWebhookEndpointBody>,
  ): Promise<WebhookEndpointDto> {
    await assertWebhookUrlAllowed(url, 'url', this.runtime);
    const signed = await this.ownerActions.verifyAndConsumeAction(req, 'webhook_endpoint.create', {
      url,
      types,
    });
    const ping = await this.runtime.dataSource.transaction(async (manager) => {
      await insertMerchantAction(manager, signed);
      const endpoint = await insertOwnerEndpoint(manager, scope, { url, types });
      if (endpoint === null) throw tooManyEndpoints();
      return openPing(manager, endpoint, url);
    });
    const status = await waitForPing(ping, this.runtime);
    if (status === 'failed') {
      await this.runtime.dataSource.transaction((manager) =>
        deleteUnverifiedEndpoint(manager, scope, ping.endpointId),
      );
      throw endpointUnreachable();
    }
    res.status(status === 'delivered' ? 201 : 202);
    return showEndpoint(await findEndpoint(ping.endpointId, scope, this.runtime));
  }

  @Owner('owner', 'staff')
  @Get()
  @ApiOperation({ summary: 'List your webhook endpoints with their status' })
  @ApiResponse({ status: 200, type: WebhookEndpointListDto })
  async listEndpoints(@CurrentScope() scope: OwnerScope): Promise<WebhookEndpointListDto> {
    const endpoints = await listOwnerEndpoints(this.runtime.dataSource.manager, scope);
    return { data: endpoints.map(showEndpoint), next_cursor: null };
  }

  @Owner('owner')
  @Patch(':id')
  @ApiOperation({ summary: 'Change the URL or the event types of an endpoint' })
  @ApiResponse({ status: 200, type: WebhookEndpointDto })
  @ApiResponse({ status: 202, type: WebhookEndpointDto, description: NO_ANSWER_YET })
  async changeEndpoint(
    @Req() req: ZkpayRequest,
    @Res({ passthrough: true }) res: Response,
    @CurrentScope() scope: OwnerScope,
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: changeWebhookEndpointBody })
    { url, types }: z.output<typeof changeWebhookEndpointBody>,
  ): Promise<WebhookEndpointDto> {
    await findEndpoint(id, scope, this.runtime);
    if (url !== undefined) await assertWebhookUrlAllowed(url, 'url', this.runtime);
    const signed = await this.ownerActions.verifyAndConsumeAction(req, 'webhook_endpoint.update', {
      endpoint_id: id,
      url,
      types,
    });
    const ping = await this.runtime.dataSource.transaction(async (manager) => {
      await insertMerchantAction(manager, signed);
      const endpoint = await updateOwnerEndpoint(manager, scope, id, { url, types });
      if (endpoint === null) throw notFound('Webhook endpoint');
      const isUrlNew = url !== undefined && endpoint.pendingUrl === url;
      return isUrlNew ? openPing(manager, endpoint, url) : null;
    });
    const status = ping === null ? 'delivered' : await waitForPing(ping, this.runtime);
    if (status === 'failed') throw endpointUnreachable();
    res.status(status === 'delivered' ? 200 : 202);
    return showEndpoint(await findEndpoint(id, scope, this.runtime));
  }

  @Owner('owner')
  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a webhook endpoint. Nothing more is sent to it' })
  @ActionSignatureHeaders()
  @ApiResponse({ status: 204 })
  async deleteEndpoint(
    @Req() req: ZkpayRequest,
    @CurrentScope() scope: OwnerScope,
    @Param('id', { schema: uuid }) id: string,
  ): Promise<void> {
    await findEndpoint(id, scope, this.runtime);
    const signed = await this.ownerActions.verifyAndConsumeAction(req, 'webhook_endpoint.delete', {
      endpoint_id: id,
    });
    await this.runtime.dataSource.transaction(async (manager) => {
      await insertMerchantAction(manager, signed);
      const isDeleted = await deleteOwnerEndpoint(manager, scope, id);
      if (!isDeleted) throw notFound('Webhook endpoint');
    });
  }

  @Owner('owner', 'staff')
  @Post(':id/ping')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Send a test webhook.ping event. A 2xx answer turns a failing or disabled endpoint back on',
  })
  @ApiResponse({ status: 202, type: TestPingDto })
  async sendTestPing(
    @CurrentScope() scope: OwnerScope,
    @Param('id', { schema: uuid }) id: string,
  ): Promise<TestPingDto> {
    const ping = await this.runtime.dataSource.transaction((manager) =>
      pingOwnerEndpoint(manager, scope, id),
    );
    if (ping === null) throw notFound('Webhook endpoint');
    return { event_id: ping.eventId, endpoint_id: id, status: 'queued' };
  }
}

function tooManyEndpoints(): ApiDomainError {
  return new ApiDomainError(
    409,
    API_ERROR_CODES.tooManyEndpoints,
    'You have as many webhook endpoints as an account can have. Delete one first.',
  );
}

function endpointUnreachable(): ApiDomainError {
  return new ApiDomainError(
    422,
    API_ERROR_CODES.endpointUnreachable,
    'The URL did not answer our signed webhook.ping with a 2xx status.',
  );
}
