import {
  createPoolReaderForFamily,
  createProviderPool,
  resolveProviders,
  type RegistryProvider,
  type RpcProviderPool,
} from '@app/chain';
import { API_ERROR_CODES, ApiDomainError, createLogger, type ApiConfig } from '@app/domain';
import type { VerifiedAnchor } from '@zkpay/core';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { unavailable } from '../common/refusals.js';

export interface ApiRuntimeOptions {
  readonly config: ApiConfig;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryProvider;
  readonly allowHttpWebhookLocalhost?: boolean;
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

export class ApiRuntimeService {
  readonly config: ApiConfig;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryProvider;
  readonly allowHttpWebhookLocalhost: boolean;
  readonly verifiedAnchorCache = new Map<string, VerifiedAnchor>();
  shuttingDown = false;
  private readonly pools = new Map<string, RpcProviderPool>();
  private readonly readers = new Map<string, unknown>();

  constructor(options: ApiRuntimeOptions) {
    this.config = options.config;
    this.dataSource = options.dataSource;
    this.redis = options.redis;
    this.registry = options.registry;
    this.allowHttpWebhookLocalhost =
      options.allowHttpWebhookLocalhost === true && options.config.NODE_ENV !== 'production';

    const logger = createLogger('api');
    for (const [caip2, providers] of resolveProviders(this.config)) {
      const network = this.registry.client.getNetwork(caip2);
      if (network === undefined) throw new Error(`The registry does not list ${caip2}`);
      const pool = createProviderPool({
        network,
        providers,
        answerWithinMs: NODE_ANSWERS_WITHIN_MS,
        logger,
      });
      this.pools.set(caip2, pool);
      this.readers.set(caip2, createPoolReaderForFamily(network.family, pool));
    }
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
