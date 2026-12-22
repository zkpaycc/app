import {
  RegistryProvider,
  RpcProviderPool,
  createPoolReaderForFamily,
  resolveRpcConfigForNetworks,
  validateRpcConfigForEnabledNetworks,
  type RpcConfigFile,
} from '@app/chain';
import {
  ZKPAY_QUEUES,
  parseBullMqConnection,
  type PrefundJobData,
  type WebhookJobData,
} from '@app/db';
import {
  API_ERROR_CODES,
  ApiDomainError,
  type ApiConfig,
} from '@app/domain';
import type { VerifiedAnchor } from '@zkpay/core';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';

export interface OwnerEmailNotification {
  readonly merchantId: string;
  readonly template:
    | 'endpoint_failing'
    | 'endpoint_disabled'
    | 'endpoint_created'
    | 'endpoint_changed'
    | 'endpoint_deleted'
    | 'destination_changed';
  readonly vars: Readonly<Record<string, string>>;
}

export type OwnerEmailSender = (notice: OwnerEmailNotification) => Promise<void>;

export interface ApiRuntimeOptions {
  readonly config: ApiConfig;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly subscriberRedis?: Redis;
  readonly registry: RegistryProvider;
  readonly rpcConfig?: RpcConfigFile;
  readonly readerOverrides?: Readonly<Record<string, unknown>>;
  readonly suiGrpcUrls?: readonly string[];
  readonly notifyOwnerEmail?: OwnerEmailSender;
  readonly allowHttpWebhookLocalhost?: boolean;
}

export const API_RUNTIME_TOKEN = Symbol('API_RUNTIME');

/**
 * Shared stateless runtime container injected across NestJS controllers & services inside `apps/api`.
 * Never imports `@app/signing` (`D-167`, `API-01`) and holds ZERO long-lived SSE sockets (checkout
 * realtime runs on Cloudflare Workers Durable Objects WebSocket Hibernation).
 */
export class ApiRuntimeService {
  readonly config: ApiConfig;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly subscriberRedis: Redis | undefined;
  readonly registry: RegistryProvider;
  readonly allowHttpWebhookLocalhost: boolean;
  readonly pools = new Map<string, RpcProviderPool>();
  readonly readers = new Map<string, unknown>();
  readonly verifiedAnchorCache = new Map<string, VerifiedAnchor>();
  readonly mismatchCounters = new Map<string, number>();
  private readonly notifyFn: OwnerEmailSender;
  private webhookQueue: Queue<WebhookJobData> | undefined;
  private prefundQueue: Queue<PrefundJobData> | undefined;
  shuttingDown = false;

  constructor(options: ApiRuntimeOptions) {
    this.config = options.config;
    this.dataSource = options.dataSource;
    this.redis = options.redis;
    this.subscriberRedis = options.subscriberRedis;
    this.registry = options.registry;
    this.allowHttpWebhookLocalhost =
      options.allowHttpWebhookLocalhost === true && options.config.NODE_ENV !== 'production';
    this.notifyFn = options.notifyOwnerEmail ?? (() => Promise.resolve());

    const rpcConfig =
      options.rpcConfig ??
      resolveRpcConfigForNetworks({
        ...(options.config.RPC_CONFIG_JSON !== undefined
          ? { rpcConfigJson: options.config.RPC_CONFIG_JSON }
          : {}),
        ...(options.config.RPC_CONFIG_PATH !== undefined
          ? { rpcConfigPath: options.config.RPC_CONFIG_PATH }
          : {}),
        enabledNetworks: options.config.enabledNetworks,
      });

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

  getWebhookQueue(): Queue<WebhookJobData> {
    if (this.webhookQueue === undefined) {
      this.webhookQueue = new Queue<WebhookJobData>(ZKPAY_QUEUES.webhooks, {
        connection: parseBullMqConnection(this.config.REDIS_URL, {
          ...(this.config.REDIS_TLS_CA_CERT !== undefined
            ? { caCertPem: this.config.REDIS_TLS_CA_CERT }
            : {}),
        }),
      });
    }
    return this.webhookQueue;
  }

  getPrefundQueue(): Queue<PrefundJobData> {
    if (this.prefundQueue === undefined) {
      this.prefundQueue = new Queue<PrefundJobData>(ZKPAY_QUEUES.prefunds, {
        connection: parseBullMqConnection(this.config.REDIS_URL, {
          ...(this.config.REDIS_TLS_CA_CERT !== undefined
            ? { caCertPem: this.config.REDIS_TLS_CA_CERT }
            : {}),
        }),
      });
    }
    return this.prefundQueue;
  }

  async closeQueues(): Promise<void> {
    this.shuttingDown = true;
    await Promise.allSettled([
      this.webhookQueue?.close(),
      this.prefundQueue?.close(),
    ]);
    this.webhookQueue = undefined;
    this.prefundQueue = undefined;
  }

  async sendOwnerEmailBestEffort(notice: OwnerEmailNotification): Promise<void> {
    try {
      await this.notifyFn(notice);
    } catch {
      // Never roll back or fail a state change on alert email failure (`webhooks.md`)
    }
  }

  /**
   * Sliding fixed-window Redis rate limiter (`API-10`).
   * `failClosed`: `true` for auth/prefund/resend (503 when Redis down); `false` for reads.
   */
  async enforceRateLimit(params: {
    readonly key: string;
    readonly limit: number;
    readonly windowSeconds: number;
    readonly failClosed?: boolean;
  }): Promise<void> {
    try {
      const count = await this.redis.incr(params.key);
      if (count === 1) {
        await this.redis.expire(params.key, params.windowSeconds);
      }
      if (count > params.limit) {
        const ttl = await this.redis.ttl(params.key);
        throw new ApiDomainError(
          429,
          API_ERROR_CODES.rateLimited,
          'Rate limit exceeded. Retry later.',
          { retryAfterSeconds: ttl > 0 ? ttl : params.windowSeconds },
        );
      }
    } catch (err) {
      if (err instanceof ApiDomainError) throw err;
      if (params.failClosed === true) {
        throw new ApiDomainError(
          503,
          API_ERROR_CODES.serviceUnavailable,
          'Rate limit store temporarily unavailable.',
          { retryAfterSeconds: 5 },
        );
      }
    }
  }
}
