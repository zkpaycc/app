import { fileURLToPath } from 'node:url';
import { Controller, Get, Inject, Res } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '#openapi-decorators';
import { checkDatabaseReadiness } from '@app/db';
import type { Response } from 'express';
import { Public } from '../auth/decorators.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';

const OPENAPI_DOCUMENT_PATH = fileURLToPath(new URL('../../openapi.json', import.meta.url));

@Controller()
export class HealthController {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  @Public()
  @Get('livez')
  @ApiTags('System')
  @ApiOperation({ summary: 'Tells whether the API is running' })
  @ApiResponse({ status: 200 })
  livez(): { readonly status: 'ok'; readonly role: 'api'; readonly version: string } {
    return { status: 'ok', role: 'api', version: this.runtime.config.IMAGE_DIGEST };
  }

  @Public()
  @Get('readyz')
  @ApiTags('System')
  @ApiOperation({ summary: 'Tells whether the API and its databases can take requests' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 503 })
  async readyz(@Res() res: Response): Promise<void> {
    const db = await checkDatabaseReadiness(this.runtime.dataSource);
    let redisOk = false;
    let redisDetail: string | undefined;
    try {
      await this.runtime.redis.ping();
      redisOk = true;
    } catch (err) {
      redisDetail = err instanceof Error ? err.message : 'redis_ping_failed';
    }

    const ok = !this.runtime.shuttingDown && db.ok && redisOk;
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ready' : 'not_ready',
      role: 'api',
      version: this.runtime.config.IMAGE_DIGEST,
      checks: {
        postgres: { ok: db.ok, ...(db.reason !== undefined ? { detail: db.reason } : {}) },
        redis: { ok: redisOk, ...(redisDetail !== undefined ? { detail: redisDetail } : {}) },
      },
    });
  }

  @Public()
  @Get('v2/registry')
  @ApiTags('Reference')
  @ApiOperation({ summary: 'The networks, coins, minimums and contracts that zkpay knows, with a SHA-256 of the file in a header' })
  @ApiResponse({ status: 200 })
  getRegistry(@Res() res: Response): void {
    res
      .status(200)
      .setHeader('content-type', 'application/json')
      .setHeader('x-zkpay-registry-sha256', this.runtime.registry.sha256)
      .setHeader('etag', `"${this.runtime.registry.sha256}"`)
      .setHeader('cache-control', 'public, max-age=60, s-maxage=300')
      .send(this.runtime.registry.rawBytes);
  }

  @Public()
  @Get('v2/openapi.json')
  @ApiTags('Reference')
  @ApiOperation({ summary: 'This OpenAPI document' })
  @ApiResponse({ status: 200 })
  getOpenApiDocument(@Res() res: Response): void {
    res
      .setHeader('access-control-allow-origin', '*')
      .setHeader('cache-control', 'public, max-age=60, s-maxage=300')
      .sendFile(OPENAPI_DOCUMENT_PATH, { cacheControl: false });
  }
}
