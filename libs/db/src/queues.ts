import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls';
import type { ConnectionOptions } from 'bullmq';
import { Redis, type RedisOptions } from 'ioredis';
import { IdleRetiringRedis } from './idle-retiring-redis.js';

export const ZKPAY_QUEUES = {
  webhooks: 'zkpay-webhooks',
  sweeps: 'zkpay-sweeps',
  prefunds: 'zkpay-prefunds',
} as const;

export interface WebhookJobData {
  readonly eventSeq: string;
  readonly eventId: string;
  readonly endpointId: string;
  readonly envelopeVersion: number;
  readonly windowStartedAtMs: number;
}

export interface SweepJobData {
  readonly network: string;
  readonly depositHex: string;
  readonly digests: readonly string[];
  readonly assets: readonly string[];
  readonly reason: 'routine' | 'wrong_asset';
}

export interface PrefundJobData {
  readonly digestHex: string;
  readonly network: string;
  readonly reason: string;
  readonly merchantId: string;
}

export interface RedisConnectionConfigOptions {
  readonly caCertPem?: string;
}

export interface RedisClientConfigOptions extends RedisConnectionConfigOptions {
  readonly maxRetriesPerRequest?: number | null;
  readonly enableReadyCheck?: boolean;
  readonly lazyConnect?: boolean;
}

export type RedisClientOptions = Omit<RedisOptions, 'replyMapping'>;

export function normalizeCaCertPem(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('-----BEGIN ')) {
    return trimmed.replace(/\\n/g, '\n');
  }
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
  if (decoded.includes('-----BEGIN ')) {
    return decoded;
  }
  return trimmed;
}

function buildTlsOptions(
  protocol: string,
  caCertPem: string | undefined,
): TlsConnectionOptions | undefined {
  if (protocol !== 'rediss:') return undefined;
  if (caCertPem !== undefined && caCertPem.trim().length > 0) {
    return {
      ca: normalizeCaCertPem(caCertPem),
      rejectUnauthorized: true,
    };
  }
  return {};
}

function parseRedisEndpoint(redisUrl: string, caCertPem: string | undefined) {
  const parsed = new URL(redisUrl);
  const dbPath = parsed.pathname.replace(/^\//, '');
  const db = dbPath.length > 0 ? Number.parseInt(dbPath, 10) : 0;
  const tls = buildTlsOptions(parsed.protocol, caCertPem);
  return {
    host: parsed.hostname || '127.0.0.1',
    port: parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : 6379,
    ...(parsed.username.length > 0 ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password.length > 0 ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(Number.isInteger(db) && db > 0 ? { db } : {}),
    ...(tls !== undefined ? { tls } : {}),
  };
}

export function parseBullMqConnection(
  redisUrl: string,
  options: RedisConnectionConfigOptions = {},
): ConnectionOptions {
  return { ...parseRedisEndpoint(redisUrl, options.caCertPem), maxRetriesPerRequest: null };
}

export function buildRedisClientOptions(
  redisUrl: string,
  options: RedisClientConfigOptions = {},
): RedisClientOptions {
  return {
    ...parseRedisEndpoint(redisUrl, options.caCertPem),
    maxRetriesPerRequest: options.maxRetriesPerRequest !== undefined ? options.maxRetriesPerRequest : 1,
    enableReadyCheck: options.enableReadyCheck ?? true,
    lazyConnect: options.lazyConnect ?? false,
  };
}

export function createRedisClient(
  redisUrl: string,
  options: RedisClientConfigOptions = {},
): Redis {
  return new Redis(buildRedisClientOptions(redisUrl, options));
}

export function createIdleRetiringRedisClient(
  redisUrl: string,
  options: RedisClientConfigOptions = {},
): Redis {
  return new IdleRetiringRedis(buildRedisClientOptions(redisUrl, options));
}
