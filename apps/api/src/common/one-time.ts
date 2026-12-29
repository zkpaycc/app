import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { failClosed } from './refusals.js';

/** EIP-4361 allows only letters and digits in a nonce. */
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
