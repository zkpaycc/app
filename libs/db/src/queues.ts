import type { ConnectionOptions } from 'bullmq';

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

/**
 * Converts a `redis://` or `rediss://` URL into BullMQ 6 `ConnectionOptions` with
 * `maxRetriesPerRequest: null` (required by BullMQ workers for blocking commands).
 */
export function parseBullMqConnection(redisUrl: string): ConnectionOptions {
  const parsed = new URL(redisUrl);
  const dbPath = parsed.pathname.replace(/^\//, '');
  const db = dbPath.length > 0 ? Number.parseInt(dbPath, 10) : 0;
  return {
    host: parsed.hostname || '127.0.0.1',
    port: parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : 6379,
    ...(parsed.username.length > 0 ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password.length > 0 ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(Number.isInteger(db) && db > 0 ? { db } : {}),
    ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
}
