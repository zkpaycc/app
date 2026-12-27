import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../../test/eventually.js';
import { REDIS_URL } from '../../../../test/stores.js';
import { BlockQueue, type BlockQueueOptions } from './block-queue.js';

type Options = BlockQueueOptions<Parameters<BlockQueue['add']>[0][number]>;

describe('BlockQueue', () => {
  const read = vi.fn<Options['read']>();
  const onGivenUp = vi.fn<Options['onGivenUp']>();
  let redis: Redis;
  let queue: BlockQueue;

  beforeAll(() => {
    redis = new Redis(REDIS_URL);
  });

  beforeEach(() => {
    read.mockReset().mockResolvedValue();
    onGivenUp.mockReset();
    queue = new BlockQueue({
      name: 'blocks',
      redis,
      retryDelayMs: 1,
      read,
      onGivenUp,
      onError: () => undefined,
    });
  });

  afterEach(async () => {
    await queue.stopReading();
    await queue.close();
    await redis.flushdb();
  });

  afterAll(async () => {
    await redis.quit();
  });

  /** What BullMQ keeps of a block when the process died `times` in a row while reading it. */
  async function dieWhileReading(height: number, times: number): Promise<void> {
    const job = `block-${String(height)}`;
    await redis.lrem('bull:blocks:wait', 0, job);
    await redis.lpush('bull:blocks:active', job);
    await redis.sadd('bull:blocks:stalled', job);
    await redis.hset(`bull:blocks:${job}`, 'stc', times - 1);
  }

  it('leaves out a block that waits or is being read, but not the one that replaced it', async () => {
    const isRead = Promise.withResolvers<undefined>();
    read.mockReturnValue(isRead.promise);
    await queue.add([{ number: 101n }, { number: 101n }]);
    queue.startReading();
    await eventually(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });

    await queue.add([{ number: 101n }, { number: 101n, hash: '0xb' }]);
    await eventually(() => {
      expect(read).toHaveBeenCalledTimes(2);
    });
    isRead.resolve(undefined);
    await queue.stopReading();

    expect(read.mock.calls).toEqual([[{ number: 101n }], [{ number: 101n, hash: '0xb' }]]);
  });

  it('gives up a block after seven failed attempts, and tells once', async () => {
    const error = new Error('no node has it');
    read.mockRejectedValue(error);
    await queue.add([{ number: 101n }]);
    queue.startReading();

    await eventually(() => {
      expect(onGivenUp).toHaveBeenCalled();
    });
    expect(onGivenUp.mock.calls).toEqual([[{ number: 101n }, error]]);
    expect(read).toHaveBeenCalledTimes(7);
    expect(await queue.countUnread()).toBe(0);
  });

  it('reads a block again when the process died while reading it', async () => {
    await queue.add([{ number: 101n }]);
    await dieWhileReading(101, 7);
    queue.startReading();

    await eventually(() => {
      expect(read).toHaveBeenCalledWith({ number: 101n });
    });
    expect(onGivenUp).not.toHaveBeenCalled();
  });

  it('gives up a block when the process died eight times while reading it, and tells', async () => {
    await queue.add([{ number: 101n }]);
    await dieWhileReading(101, 8);
    queue.startReading();

    await eventually(() => {
      expect(onGivenUp).toHaveBeenCalledExactlyOnceWith({ number: 101n }, expect.any(Error));
    });
    expect(read).not.toHaveBeenCalled();
    expect(await queue.countUnread()).toBe(0);
  });
});
