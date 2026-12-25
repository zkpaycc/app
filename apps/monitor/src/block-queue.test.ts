import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BlockQueue, type QueuedBlock } from './block-queue.js';

const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';

describe('BlockQueue', () => {
  let redis: Redis;
  let queue: BlockQueue;

  beforeAll(() => {
    redis = new Redis(REDIS_URL);
  });

  afterEach(async () => {
    await queue.stopReading();
    await queue.close();
    await redis.flushdb();
  });

  afterAll(async () => {
    await redis.quit();
  });

  it('leaves out a block that waits or is being read, but not the one that replaced it', async () => {
    const reads: QueuedBlock[] = [];
    const isRead = Promise.withResolvers<undefined>();
    queue = new BlockQueue({
      name: 'blocks',
      redis,
      read: async (block) => {
        reads.push(block);
        await isRead.promise;
      },
      onGivenUp: () => undefined,
      onError: () => undefined,
    });
    await queue.add([{ number: 101n }, { number: 101n }]);
    queue.startReading();
    await vi.waitFor(() => {
      expect(reads).toHaveLength(1);
    });

    await queue.add([{ number: 101n }, { number: 101n, hash: '0xb' }]);
    await vi.waitFor(() => {
      expect(reads).toHaveLength(2);
    });
    isRead.resolve(undefined);
    await queue.stopReading();

    expect(reads).toEqual([{ number: 101n }, { number: 101n, hash: '0xb' }]);
  });
});
