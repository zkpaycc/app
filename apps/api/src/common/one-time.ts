import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { failClosed } from './refusals.js';

/** Generates a 128-bit alphanumeric nonce valid for SIWE (EIP-4361), SIWS, Sui, and action challenges. */
export function generateChallengeNonce(): string {
  return randomBytes(16).toString('hex');
}

export async function keepOnce(
  redis: Redis,
  key: string,
  value: object,
  ttlSeconds: number,
): Promise<void> {
  await failClosed(() => redis.set(key, JSON.stringify(value), 'EX', ttlSeconds));
}

export async function takeOnce(redis: Redis, key: string): Promise<unknown> {
  const text = await failClosed(() => redis.getdel(key));
  return text === null ? null : JSON.parse(text);
}
