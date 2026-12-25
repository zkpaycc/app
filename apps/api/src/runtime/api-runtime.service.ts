import {
  RegistryProvider,
  RpcProviderPool,
  createPoolReaderForFamily,
  resolveRpcConfigForNetworks,
  validateRpcConfigForEnabledNetworks,
  type RpcConfigFile,
} from '@app/chain';
import { API_ERROR_CODES, ApiDomainError, type ApiConfig } from '@app/domain';
import type { VerifiedAnchor } from '@zkpay/core';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { unavailable } from '../common/refusals.js';

export interface ApiRuntimeOptions {
  readonly config: ApiConfig;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryProvider;
  readonly rpcConfig?: RpcConfigFile;
  readonly readerOverrides?: Readonly<Record<string, unknown>>;
  readonly suiGrpcUrls?: readonly string[];
  readonly allowHttpWebhookLocalhost?: boolean;
}

export interface RateLimit {
  readonly key: string;
  readonly limit: number;
  readonly windowSeconds: number;
  readonly failClosed?: boolean;
}

export const API_RUNTIME_TOKEN = Symbol('API_RUNTIME');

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
  readonly pools = new Map<string, RpcProviderPool>();
  readonly readers = new Map<string, unknown>();
  readonly verifiedAnchorCache = new Map<string, VerifiedAnchor>();
  shuttingDown = false;

  constructor(options: ApiRuntimeOptions) {
    this.config = options.config;
    this.dataSource = options.dataSource;
    this.redis = options.redis;
    this.registry = options.registry;
    this.allowHttpWebhookLocalhost =
      options.allowHttpWebhookLocalhost === true && options.config.NODE_ENV !== 'production';

    const rpcConfig = options.rpcConfig ?? resolveRpcConfigForNetworks(options.config);

    if (rpcConfig !== undefined) {
      if (options.config.enabledNetworks.length > 0 && options.readerOverrides === undefined) {
        validateRpcConfigForEnabledNetworks(rpcConfig, options.config.enabledNetworks);
      }
      for (const [caip2, providers] of Object.entries(rpcConfig.networks)) {
        const pool = new RpcProviderPool({ network: caip2, providers });
        this.pools.set(caip2, pool);
        const net = this.registry.client.getNetwork(caip2);
        if (net !== undefined) {
          const reader = createPoolReaderForFamily(net.family, pool);
          if (reader !== undefined) {
            this.readers.set(caip2, reader);
          }
        }
      }
    }

    if (options.readerOverrides !== undefined) {
      for (const [caip2, reader] of Object.entries(options.readerOverrides)) {
        this.readers.set(caip2, reader);
      }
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
