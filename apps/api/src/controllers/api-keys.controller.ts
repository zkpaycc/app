import {
  insertMerchantAction,
  listOwnerApiKeys,
  revokeOwnerApiKey,
  type OwnerScope,
} from '@app/db';
import { formatUtcSeconds } from '@app/domain';
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import type { z } from 'zod';
import { ApiOperation, ApiResponse, ApiTags } from '#openapi-decorators';
import { createStoredApiKey } from '../auth/create-api-key.js';
import { CurrentScope, Owner } from '../auth/decorators.js';
import { OwnerActionsService } from '../auth/owner-actions.service.js';
import type { ZkpayRequest } from '../common/http.types.js';
import { notFound } from '../common/refusals.js';
import { ApiKeyListDto, CreatedApiKeyDto } from '../openapi/account.dto.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { createApiKeyBody } from '../schemas/api-keys.js';
import { uuid } from '../schemas/text.js';

@ApiTags('Account')
@Controller('v2/api-keys')
export class ApiKeysController {
  constructor(
    @Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService,
    private readonly ownerActions: OwnerActionsService,
  ) {}

  @Owner('owner')
  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Create an API key, test or live. The secret is shown only this once' })
  @ApiResponse({ status: 201, type: CreatedApiKeyDto })
  async createApiKey(
    @Req() req: ZkpayRequest,
    @CurrentScope() scope: OwnerScope,
    @Body({ schema: createApiKeyBody })
    { name, scopes, test_mode }: z.output<typeof createApiKeyBody>,
  ): Promise<CreatedApiKeyDto> {
    const signed = await this.ownerActions.verifyAndConsumeAction(req, 'api_key.create', {
      name,
      scopes,
      test_mode,
    });
    return this.runtime.dataSource.transaction(async (manager) => {
      const { id: createdActionId } = await insertMerchantAction(manager, signed);
      return createStoredApiKey(manager, scope, {
        name,
        scopes,
        testMode: test_mode,
        createdActionId,
      });
    });
  }

  @Owner('owner', 'staff')
  @Get()
  @ApiOperation({ summary: 'List your API keys. The secrets are never returned' })
  @ApiResponse({ status: 200, type: ApiKeyListDto })
  async listApiKeys(@CurrentScope() scope: OwnerScope): Promise<ApiKeyListDto> {
    const keys = await listOwnerApiKeys(this.runtime.dataSource.manager, scope);
    return {
      data: keys.map((key) => ({
        id: key.id,
        name: key.name,
        prefix: key.prefix,
        scopes: key.scopes,
        test_mode: key.testMode,
        created_at: formatUtcSeconds(key.createdAt),
        last_used_at: key.lastUsedAt === null ? null : formatUtcSeconds(key.lastUsedAt),
        revoked_at: key.revokedAt === null ? null : formatUtcSeconds(key.revokedAt),
      })),
      next_cursor: null,
    };
  }

  @Owner('owner')
  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Revoke an API key. It stops working immediately' })
  @ApiResponse({ status: 204 })
  async revokeApiKey(
    @CurrentScope() scope: OwnerScope,
    @Param('id', { schema: uuid }) id: string,
  ): Promise<void> {
    const isKnown = await revokeOwnerApiKey(this.runtime.dataSource.manager, scope, id);
    if (!isKnown) throw notFound('API key');
  }
}
