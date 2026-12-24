import { fileURLToPath } from 'node:url';
import { Controller, Get, Inject, Query, Res } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiTags } from '#openapi-decorators';
import { checkDatabaseReadiness, type CachedAssetPolicy } from '@app/db';
import { formatUtcSeconds } from '@app/domain';
import type { Response } from 'express';
import { Public } from '../auth/decorators.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';

const OPENAPI_DOCUMENT_PATH = fileURLToPath(new URL('../../openapi.json', import.meta.url));
const POLICY_STALE_MS = 24 * 60 * 60 * 1000;

function parseSafeThreshold(raw: string | undefined): bigint {
  return raw !== undefined && /^[0-9]+$/.test(raw) ? BigInt(raw) : 0n;
}

@ApiTags('System')
@Controller()
export class HealthController {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  @Public()
  @Get('livez')
  @ApiOperation({ summary: 'Liveness probe' })
  @ApiResponse({ status: 200 })
  livez(): { readonly status: 'ok'; readonly role: 'api'; readonly version: string } {
    return { status: 'ok', role: 'api', version: this.runtime.config.IMAGE_DIGEST };
  }

  @Public()
  @Get('readyz')
  @ApiOperation({ summary: 'Readiness probe (Postgres + required migration + Redis)' })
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
  @ApiOperation({ summary: 'Return exact loaded registry snapshot bytes with SHA-256 header' })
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
  @ApiOperation({ summary: 'This OpenAPI document' })
  @ApiResponse({ status: 200 })
  getOpenApiDocument(@Res() res: Response): void {
    res
      .setHeader('access-control-allow-origin', '*')
      .setHeader('cache-control', 'public, max-age=60, s-maxage=300')
      .sendFile(OPENAPI_DOCUMENT_PATH, { cacheControl: false });
  }

  @Public()
  @Get('v2/minimums')
  @ApiOperation({ summary: 'Effective sweep thresholds and guidance minimums per (network, asset)' })
  @ApiQuery({ name: 'network', required: false })
  @ApiResponse({ status: 200 })
  async getMinimums(@Query('network') network?: string): Promise<{
    readonly data: Array<{
      readonly network: string;
      readonly asset: string;
      readonly sweep_threshold: string;
      readonly registry_threshold: string;
      readonly min_amount: string | null;
      readonly computed_at: string | null;
    }>;
  }> {
    const snapshot = this.runtime.registry.client.getSnapshot();
    const assets = snapshot.assets.filter(
      (a) => network === undefined || network.length === 0 || a.network === network,
    );

    const policyMap = new Map<string, CachedAssetPolicy>();
    if (assets.length > 0) {
      const keys = assets.map((a) => `zkpay:policy:${a.network}:${a.id}`);
      const rawValues = await this.runtime.redis.mget(...keys).catch(() => assets.map(() => null));
      for (let i = 0; i < assets.length; i += 1) {
        const raw = rawValues[i];
        const a = assets[i];
        if (raw === null || raw === undefined || a === undefined) continue;
        try {
          policyMap.set(`${a.network}\0${a.id}`, JSON.parse(raw) as CachedAssetPolicy);
        } catch {
          // Ignore malformed entry
        }
      }
    }

    const nowMs = Date.now();
    const data = assets.map((asset) => {
      const regThreshold = parseSafeThreshold(asset.sweepThreshold);
      const policy = policyMap.get(`${asset.network}\0${asset.id}`);
      const computedDate = policy !== undefined ? new Date(policy.computedAt) : null;
      const isFresh =
        policy !== undefined &&
        computedDate !== null &&
        !Number.isNaN(computedDate.getTime()) &&
        nowMs - computedDate.getTime() <= POLICY_STALE_MS;
      const effective =
        isFresh && parseSafeThreshold(policy.sweepThreshold) > regThreshold
          ? parseSafeThreshold(policy.sweepThreshold)
          : regThreshold;

      return {
        network: asset.network,
        asset: asset.id,
        sweep_threshold: effective.toString(10),
        registry_threshold: regThreshold.toString(10),
        min_amount: isFresh ? policy.minAmount : null,
        computed_at: isFresh ? formatUtcSeconds(computedDate) : null,
      };
    });

    return { data };
  }
}
