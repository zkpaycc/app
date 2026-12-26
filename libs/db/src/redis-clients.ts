import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls';
import type { Redis } from 'ioredis';
import { IdleRetiringRedis } from './idle-retiring-redis.js';
import { TimeLimitedRedis, type RedisClientOptions } from './time-limited-redis.js';

const DEFAULT_PORT = 6379;

export interface RedisConnectionConfigOptions {
  readonly caCertPem?: string | undefined;
}

export function createRedisClient(
  redisUrl: string,
  { caCertPem }: RedisConnectionConfigOptions = {},
): Redis {
  return new TimeLimitedRedis(readRedisOptions(redisUrl, caCertPem));
}

export function createIdleRetiringRedisClient(
  redisUrl: string,
  { caCertPem }: RedisConnectionConfigOptions = {},
): Redis {
  return new IdleRetiringRedis(readRedisOptions(redisUrl, caCertPem));
}

export function readRedisOptions(redisUrl: string, caCertPem = ''): RedisClientOptions {
  const { protocol, hostname, port, username, password, pathname } = new URL(redisUrl);
  const db = Number(pathname.slice(1));
  return {
    host: hostname.replace(/^\[|\]$/g, ''),
    port: port === '' ? DEFAULT_PORT : Number(port),
    ...(username !== '' && { username: decodeURIComponent(username) }),
    ...(password !== '' && { password: decodeURIComponent(password) }),
    ...(db > 0 && { db }),
    ...(protocol === 'rediss:' && { tls: tlsOptionsOf(caCertPem.trim()) }),
  };
}

function tlsOptionsOf(caCertPem: string): TlsConnectionOptions {
  return caCertPem === '' ? {} : { ca: readCertificate(caCertPem), rejectUnauthorized: true };
}

/** Secret stores hold it as PEM, as PEM with escaped line breaks, or in base64. */
function readCertificate(raw: string): string {
  return raw.includes('-----BEGIN ')
    ? raw.replaceAll(String.raw`\n`, '\n')
    : Buffer.from(raw, 'base64').toString('utf8').trim();
}
