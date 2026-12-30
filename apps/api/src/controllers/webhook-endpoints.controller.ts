import {
  clearPendingEndpointUrl,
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
} from '@nestjs/common';
import type { z } from 'zod';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '#openapi-decorators';
import { ActionSignatureHeaders, CurrentScope, Owner, OWNER_SIGNS } from '../auth/decorators.js';
import { OwnerActionsService } from '../auth/owner-actions.service.js';
import type { ZkpayRequest } from '../common/http.types.js';
import { notFound } from '../common/refusals.js';
import { WEBHOOK_ENDPOINT } from '../openapi/examples.dto.js';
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

@ApiTags('Webhooks')
@Controller('v2/webhook-endpoints')
export class WebhookEndpointsController {
  constructor(
    @Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService,
    private readonly ownerActions: OwnerActionsService,
  ) {}

  @Owner('owner')
  @Post()
  @HttpCode(201)
  @ApiOperation({
    summary: 'Add an endpoint',
    description:
      `Adds a webhook endpoint, a URL that your events go to. zkpay sends a signed \`webhook.ping\` to it first, which has 5 seconds to answer 2xx. If it does not, the endpoint is not added and the request fails with \`endpoint_unreachable\`. An account can have 20 endpoints. ${OWNER_SIGNS}`,
  })
  @ApiResponse({ status: 201, type: WebhookEndpointDto })
  async createEndpoint(
    @Req() req: ZkpayRequest,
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
    if (status !== 'delivered') {
      await this.runtime.dataSource.transaction((manager) =>
        deleteUnverifiedEndpoint(manager, scope, ping.endpointId),
      );
      throw endpointUnreachable();
    }
    return showEndpoint(await findEndpoint(ping.endpointId, scope, this.runtime));
  }

  @Owner('owner', 'staff')
  @Get()
  @ApiOperation({
    summary: 'List endpoints',
    description: 'Returns every webhook endpoint with its URL, event types and status.',
  })
  @ApiResponse({ status: 200, type: WebhookEndpointListDto })
  async listEndpoints(@CurrentScope() scope: OwnerScope): Promise<WebhookEndpointListDto> {
    const endpoints = await listOwnerEndpoints(this.runtime.dataSource.manager, scope);
    return { data: endpoints.map(showEndpoint), next_cursor: null };
  }

  @Owner('owner')
  @Patch(':id')
  @ApiOperation({
    summary: 'Update an endpoint',
    description:
      `Changes the URL, the event types or both. Your events go to the old URL and event types until the new URL has answered a signed \`webhook.ping\` with 2xx. If it does not within 5 seconds, the old URL and event types stay and the request fails with \`endpoint_unreachable\`. ${OWNER_SIGNS}`,
  })
  @ApiParam({ name: 'id', description: 'The id of the webhook endpoint.' })
  @ApiResponse({ status: 200, type: WebhookEndpointDto })
  async changeEndpoint(
    @Req() req: ZkpayRequest,
    @CurrentScope() scope: OwnerScope,
    @Param('id', { schema: uuid.meta({ example: WEBHOOK_ENDPOINT.id }) }) id: string,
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
    if (ping !== null && url !== undefined) {
      const status = await waitForPing(ping, this.runtime);
      if (status !== 'delivered') {
        await this.runtime.dataSource.transaction((manager) =>
          clearPendingEndpointUrl(manager, scope, id, url),
        );
        throw endpointUnreachable();
      }
    }
    return showEndpoint(await findEndpoint(id, scope, this.runtime));
  }

  @Owner('owner')
  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Delete an endpoint',
    description:
      `Deletes a webhook endpoint. Nothing more is sent to it, not even events that are waiting for another attempt. ${OWNER_SIGNS}`,
  })
  @ApiParam({ name: 'id', description: 'The id of the webhook endpoint.' })
  @ActionSignatureHeaders()
  @ApiResponse({ status: 204, description: 'The endpoint is deleted.' })
  async deleteEndpoint(
    @Req() req: ZkpayRequest,
    @CurrentScope() scope: OwnerScope,
    @Param('id', { schema: uuid.meta({ example: WEBHOOK_ENDPOINT.id }) }) id: string,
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
    summary: 'Ping an endpoint',
    description:
      'Tests the endpoint with one signed `webhook.ping`, without retries. A 2xx answer also makes a `failing` endpoint `active` again.',
  })
  @ApiParam({ name: 'id', description: 'The id of the webhook endpoint.' })
  @ApiResponse({ status: 202, type: TestPingDto })
  async sendTestPing(
    @CurrentScope() scope: OwnerScope,
    @Param('id', { schema: uuid.meta({ example: WEBHOOK_ENDPOINT.id }) }) id: string,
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
