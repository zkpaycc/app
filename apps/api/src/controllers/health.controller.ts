import { fileURLToPath } from 'node:url';
import { checkDatastores } from '@app/db';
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
  @ApiOperation({
    summary: 'Check that the API runs',
    description: 'Answers as long as the API runs, without asking the databases.',
  })
  @ApiResponse({ status: 200, type: LivenessDto })
  livez(): LivenessDto {
    return { status: 'ok', role: 'api', version: this.runtime.config.IMAGE_TAG };
  }

  @Public()
  @Get('readyz')
  @ApiTags('System')
  @ApiOperation({
    summary: 'Check that the API is ready',
    description:
      'Says whether the API can take requests. It also asks the databases. The answer is a 503 if one of them fails or the API is shutting down.',
  })
  @ApiResponse({ status: 200, type: ReadinessDto })
  @ApiResponse({ status: 503, type: ReadinessDto })
  async readyz(@Res({ passthrough: true }) res: Response): Promise<ReadinessDto> {
    const { dataSource, redis, shuttingDown, config } = this.runtime;
    const datastores = await checkDatastores({ dataSource, redis, logger });
    const isReady = datastores.ok && !shuttingDown;
    res.status(isReady ? 200 : 503);
    return {
      status: isReady ? 'ready' : 'not_ready',
      role: 'api',
      version: config.IMAGE_TAG,
      checks: datastores.checks,
    };
  }

  @Public()
  @Get('v2/registry')
  @ApiTags('Reference')
  @ApiOperation({
    summary: 'Get the registry',
    description:
      'Returns the networks, assets, minimums and contracts that zkpay knows, as one JSON file. The `x-zkpay-registry-sha256` header holds the SHA-256 hash of the file.',
  })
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
  @ApiOperation({
    summary: 'Get the OpenAPI document',
    description: 'Returns the document that describes this API, for your tools to read.',
  })
  @ApiResponse({ status: 200, ...ANY_JSON_OBJECT })
  getOpenApiDocument(@Res() res: Response): void {
    res
      .setHeader('cache-control', SHARED_CACHE)
      .sendFile(OPENAPI_DOCUMENT_PATH, { cacheControl: false });
  }
}
