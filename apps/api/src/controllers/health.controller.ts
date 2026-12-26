import { fileURLToPath } from 'node:url';
import { checkDatabaseReadiness } from '@app/db';
import { createLogger } from '@app/domain';
import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiOperation, ApiResponse, ApiTags } from '#openapi-decorators';
import { Public } from '../auth/decorators.js';
import { LivenessDto, ReadinessDto } from '../openapi/system.dto.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';

const OPENAPI_DOCUMENT_PATH = fileURLToPath(new URL('../../openapi.json', import.meta.url));
const SHARED_CACHE = 'public, max-age=60, s-maxage=300';
const ANY_JSON_OBJECT = { schema: { type: 'object', additionalProperties: true } };

const logger = createLogger('api');

@Controller()
export class HealthController {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  @Public()
  @Get('livez')
  @ApiTags('System')
  @ApiOperation({ summary: 'Tells whether the API is running' })
  @ApiResponse({ status: 200, type: LivenessDto })
  livez(): LivenessDto {
    return { status: 'ok', role: 'api', version: this.runtime.config.IMAGE_DIGEST };
  }

  @Public()
  @Get('readyz')
  @ApiTags('System')
  @ApiOperation({ summary: 'Tells whether the API and its databases can take requests' })
  @ApiResponse({ status: 200, type: ReadinessDto })
  @ApiResponse({ status: 503, type: ReadinessDto })
  async readyz(@Res({ passthrough: true }) res: Response): Promise<ReadinessDto> {
    const { dataSource, shuttingDown } = this.runtime;
    const [postgres, redis] = await Promise.all([
      checkDatabaseReadiness(dataSource),
      this.checkRedis(),
    ]);
    const isReady = !shuttingDown && postgres.ok && redis.ok;
    if (!isReady) logger.warn('api_not_ready', { shutting_down: shuttingDown, postgres, redis });
    res.status(isReady ? 200 : 503);
    return {
      status: isReady ? 'ready' : 'not_ready',
      role: 'api',
      version: this.runtime.config.IMAGE_DIGEST,
      checks: { postgres: { ok: postgres.ok }, redis: { ok: redis.ok } },
    };
  }

  @Public()
  @Get('v2/registry')
  @ApiTags('Reference')
  @ApiOperation({ summary: 'The networks, coins, minimums and contracts that zkpay knows, with a SHA-256 of the file in a header' })
  @ApiResponse({ status: 200, ...ANY_JSON_OBJECT })
  getRegistry(@Res() res: Response): void {
    const { sha256, rawBytes } = this.runtime.registry;
    res
      .setHeader('content-type', 'application/json')
      .setHeader('x-zkpay-registry-sha256', sha256)
      .setHeader('etag', `"${sha256}"`)
      .setHeader('cache-control', SHARED_CACHE)
      .send(rawBytes);
  }

  @Public()
  @Get('v2/openapi.json')
  @ApiTags('Reference')
  @ApiOperation({ summary: 'This OpenAPI document' })
  @ApiResponse({ status: 200, ...ANY_JSON_OBJECT })
  getOpenApiDocument(@Res() res: Response): void {
    res
      .setHeader('cache-control', SHARED_CACHE)
      .sendFile(OPENAPI_DOCUMENT_PATH, { cacheControl: false });
  }

  private async checkRedis(): Promise<{ readonly ok: boolean; readonly reason?: unknown }> {
    try {
      await this.runtime.redis.ping();
      return { ok: true };
    } catch (reason) {
      return { ok: false, reason };
    }
  }
}
