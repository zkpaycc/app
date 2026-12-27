import {
  CHAIN_FAMILIES,
  ContractChecks,
  createProviderPool,
  listServedNetworks,
  resolveProviders,
  type RegistryProvider,
  type RpcProviderPool,
} from '@app/chain';
import { API_ERROR_CODES, ApiDomainError, createLogger, type ApiConfig } from '@app/domain';
import { SsrfSafeClient } from '@app/http';
import type { OnApplicationShutdown } from '@nestjs/common';
import type { RegistryClient } from '@zkpay/registry';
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

/** Leaves time to ask other nodes before the SDK gives up on us, which is after 10 seconds. */
const NODE_ANSWERS_WITHIN_MS = 3_000;

/** In one step, so that no counter stays without an end. */
const COUNT_CALL = `
  local calls = redis.call('INCR', KEYS[1])
  if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
  return { calls, redis.call('TTL', KEYS[1]) }`;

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

  async enforceRateLimit({ key, limit, windowSeconds, failClosed = false }: RateLimit): Promise<void> {
    let counted: [calls: number, secondsLeft: number];
    try {
      counted = (await this.redis.eval(COUNT_CALL, 1, key, windowSeconds)) as typeof counted;
    } catch (error) {
      if (failClosed) throw unavailable(error);
      return;
    }
    const [calls, secondsLeft] = counted;
    if (calls <= limit) return;
    throw new ApiDomainError(
      429,
      API_ERROR_CODES.rateLimited,
      `Too many calls. Try again in ${String(secondsLeft)} seconds.`,
      { retryAfterSeconds: secondsLeft },
    );
  }
}

/** A typo would leave the network open that somebody wants to close in an emergency. */
function assertListed(closedNetworks: readonly string[], registry: RegistryClient): void {
  const unknown = closedNetworks.find((network) => registry.getNetwork(network) === undefined);
  if (unknown === undefined) return;
  throw new Error(
    `Config error: ISSUANCE_CLOSED_NETWORKS names ${unknown}, which the registry does not list`,
  );
}
