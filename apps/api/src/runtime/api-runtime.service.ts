import {
  CHAIN_FAMILIES,
  ContractChecks,
  SuiRegistryDirectory,
  createProviderPool,
  listServedNetworks,
  resolveProviders,
  type RegistryProvider,
  type RpcProviderPool,
} from '@app/chain';
import { API_ERROR_CODES, ApiDomainError, createLogger, type ApiConfig } from '@app/domain';
import { SsrfSafeClient } from '@app/http';
import type { OnApplicationShutdown } from '@nestjs/common';
import type { SuiReader } from '@zkpay/core';
import { activeAnchors, type RegistryClient, type SchemeDeployment } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { unavailable } from '../common/refusals.js';

interface ApiRuntimeOptions {
  readonly config: ApiConfig;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryProvider;
}

export interface RateLimit {
  readonly key: string;
  readonly limit: number;
  readonly windowSeconds: number;
  readonly failClosed?: boolean;
}

export const API_RUNTIME_TOKEN = Symbol('API_RUNTIME');

/** The SDK gives up after 10 seconds, and other nodes have to be asked before that. */
const NODE_ANSWERS_WITHIN_MS = 3_000;

const COUNT_CALL = `
  local calls = redis.call('INCR', KEYS[1])
  local ms = redis.call('PTTL', KEYS[1])
  if ms < 0 then
    ms = tonumber(ARGV[1])
    redis.call('PEXPIRE', KEYS[1], ms)
  end
  return { calls, ms }`;

export class ApiRuntimeService implements OnApplicationShutdown {
  readonly config: ApiConfig;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryProvider;
  readonly webhookProbeClient: SsrfSafeClient;
  shuttingDown = false;
  private readonly pools = new Map<string, RpcProviderPool>();
  private readonly readers = new Map<string, unknown>();
  readonly contracts = new ContractChecks(this.readers);
  readonly suiRegistries: SuiRegistryDirectory;

  constructor(options: ApiRuntimeOptions) {
    this.config = options.config;
    this.dataSource = options.dataSource;
    this.redis = options.redis;
    this.registry = options.registry;
    this.webhookProbeClient = new SsrfSafeClient({
      allowLocalhost: this.config.ALLOW_LOCAL_WEBHOOKS,
      limits: { totalMs: 5_000 },
    });

    assertListed(this.config.issuanceClosedNetworks, this.registry.client);
    const logger = createLogger('api');
    this.suiRegistries = new SuiRegistryDirectory(logger);
    const served = listServedNetworks(this.registry.client);
    for (const { network, providers } of resolveProviders(this.config, served)) {
      const pool = createProviderPool({
        network,
        providers,
        answerWithinMs: NODE_ANSWERS_WITHIN_MS,
        logger,
      });
      this.pools.set(network.caip2, pool);
      this.readers.set(network.caip2, CHAIN_FAMILIES.get(network.family)?.createReader(pool));
    }
  }

  onApplicationShutdown(): void {
    this.webhookProbeClient.close();
  }

  getReader(caip2: string): unknown {
    return this.readers.get(caip2);
  }

  getPool(caip2: string): RpcProviderPool | undefined {
    return this.pools.get(caip2);
  }

  pickSuiRegistry(caip2: string, deployment: SchemeDeployment): Promise<string> {
    return this.suiRegistries.pick(
      caip2,
      deployment,
      this.readers.get(caip2) as SuiReader | undefined,
      this.config.suiExcludedRegistries,
    );
  }

  async listValidAnchors(
    caip2: string,
    deployment: SchemeDeployment,
  ): Promise<readonly string[]> {
    const listed = activeAnchors(deployment);
    if (deployment.rootId === undefined) return listed;
    const discovered = await this.suiRegistries.list(
      caip2,
      deployment,
      this.readers.get(caip2) as SuiReader | undefined,
    );
    return [...new Set([...listed, ...discovered.map((entry) => entry.id)])];
  }

  async enforceRateLimit({ key, limit, windowSeconds, failClosed = false }: RateLimit): Promise<void> {
    let counted: [calls: number, msLeft: number];
    try {
      counted = (await this.redis.eval(COUNT_CALL, 1, key, windowSeconds * 1_000)) as typeof counted;
    } catch (error) {
      if (failClosed) throw unavailable(error);
      return;
    }
    const [calls, msLeft] = counted;
    if (calls <= limit) return;
    const retryAfterSeconds = Math.max(1, Math.ceil(msLeft / 1_000));
    throw new ApiDomainError(
      429,
      API_ERROR_CODES.rateLimited,
      `Too many calls. Try again in ${String(retryAfterSeconds)} seconds.`,
      { retryAfterSeconds },
    );
  }
}

function assertListed(closedNetworks: readonly string[], registry: RegistryClient): void {
  const unknown = closedNetworks.find((network) => registry.getNetwork(network) === undefined);
  if (unknown === undefined) return;
  throw new Error(
    `Config error: ISSUANCE_CLOSED_NETWORKS names ${unknown}, which the registry does not list`,
  );
}
