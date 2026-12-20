import { Controller, Get, Inject, Query, Res } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AssetPolicyEntity, checkDatabaseReadiness } from '@app/db';
import { formatUtcSeconds } from '@app/domain';
import type { Response } from 'express';
import { Public } from '../auth/decorators.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';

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
  livez(): { readonly status: 'ok'; readonly role: 'api' } {
    return { status: 'ok', role: 'api' };
  }

  @Public()
  @Get('readyz')
  @ApiOperation({ summary: 'Readiness probe (Postgres + latest migration + Redis)' })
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
      .send(this.runtime.registry.rawBytes);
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

    const policyRows = await this.runtime.dataSource
      .getRepository(AssetPolicyEntity)
      .createQueryBuilder('ap')
      .where(network !== undefined && network.length > 0 ? 'ap.network = :net' : '1=1', {
        net: network,
      })
      .getMany();

    const policyMap = new Map<string, AssetPolicyEntity>();
    for (const row of policyRows) {
      policyMap.set(`${row.network}\0${row.asset}`, row);
    }

    const nowMs = Date.now();
    const data = assets.map((asset) => {
      const regThreshold = parseSafeThreshold(asset.sweepThreshold);
      const policy = policyMap.get(`${asset.network}\0${asset.id}`);
      const isFresh =
        policy !== undefined && nowMs - policy.computedAt.getTime() <= POLICY_STALE_MS;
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
        computed_at: isFresh ? formatUtcSeconds(policy.computedAt) : null,
      };
    });

    return { data };
  }
}
