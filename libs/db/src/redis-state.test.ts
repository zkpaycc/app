import type { PayerPaymentProjection } from '@app/domain';
import type { Redis } from 'ioredis';
import { beforeEach, describe, expect, it } from 'vitest';
import { createRedisClient } from './queues.js';
import { setCachedPayerProjection, touchCheckoutActivity } from './redis-state.js';

const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';

describe('optional Redis writes on a closed connection', () => {
  let redis: Redis;

  beforeEach(async () => {
    redis = createRedisClient(REDIS_URL);
    await redis.quit();
  });

  it('tells the caller that the checkout activity was not recorded', async () => {
    await expect(touchCheckoutActivity(redis, 'ab')).rejects.toThrow('Connection is closed');
  });

  it('tells the caller that the payer projection was not cached', async () => {
    const projection = {} as PayerPaymentProjection;
    await expect(setCachedPayerProjection(redis, 'ab', 1, projection)).rejects.toThrow(
      'Connection is closed',
    );
  });
});
