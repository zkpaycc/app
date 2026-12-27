import { setTimeout as wait } from 'node:timers/promises';
import { createRedisClient } from '@app/db';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../../test/eventually.js';
import { REDIS_URL } from '../../../../test/stores.js';
import { UnreliableNetwork } from '../../../../test/unreliable-network.js';
import { SignatureError } from './courier.js';
import { LaneQueue, type LaneQueueOptions } from './lane-queue.js';

describe('LaneQueue', () => {
  let redis: Redis;
  let queues: LaneQueue[];
  let running: string[];
  let started: string[];
  let end: PromiseWithResolvers<void>;
  const onError = vi.fn<LaneQueueOptions['onError']>();
  const onTurnEnd = vi.fn<LaneQueueOptions['onTurnEnd']>();
  const deliverNext = vi.fn<LaneQueueOptions['deliverNext']>();

  beforeAll(() => {
    redis = createRedisClient(REDIS_URL);
  });

  beforeEach(async () => {
    await redis.flushdb();
    [queues, running, started] = [[], [], []];
    end = Promise.withResolvers();
    onError.mockReset();
    onTurnEnd.mockReset();
    deliverNext.mockReset().mockImplementation(async (receiver) => {
      started.push(receiver);
      running.push(receiver);
      await end.promise;
      running.splice(running.indexOf(receiver), 1);
    });
  });

  afterEach(async () => {
    end.resolve();
    await Promise.all(queues.map((queue) => queue.stopTurns()));
    await Promise.all(queues.map((queue) => queue.close()));
  });

  afterAll(() => {
    redis.disconnect();
  });

  const open = (options: Partial<LaneQueueOptions> = {}): LaneQueue => {
    const queue = new LaneQueue({
      lane: 'answering',
      budget: { signaturesPerSecond: 1_000, signaturesPerWebhook: 1 },
      aheadMs: 3_000,
      redis,
      deliverNext,
      onTurnEnd,
      onError,
      ...options,
    });
    queues.push(queue);
    return queue;
  };

  const aMoment = (): Promise<void> => wait(150);

  const many = (count: number): { receiver: string; due: number }[] =>
    Array.from({ length: count }, (_, n) => ({ receiver: `r${String(n)}`, due: 1 }));

  /** Waits until these have their turns, and then a moment longer, in which nobody else may start. */
  const expectTurnsOf = async (...receivers: string[]): Promise<void> => {
    await eventually(() => {
      expect(running.length).toBeGreaterThanOrEqual(receivers.length);
    });
    await aMoment();
    expect(running.toSorted()).toEqual(receivers);
  };

  it('gives a receiver one turn for each delivery that is due', async () => {
    await open().fill([
      { receiver: 'a', due: 1 },
      { receiver: 'b', due: 3 },
    ]);

    await expectTurnsOf('a', 'b', 'b', 'b');
  });

  it.each([
    ['answering', ['a', 'a', 'a', 'a']],
    ['failing', ['a']],
  ] as const)('in the lane %s gives it only the turns %j at once, also from two relays', async (lane, turns) => {
    const relays = [open({ lane }), open({ lane })];
    for (const relay of relays) await relay.fill([{ receiver: 'a', due: 50 }]);
    await expectTurnsOf(...turns);

    for (const relay of relays) await relay.fill([{ receiver: 'a', due: 50 }]);

    await expectTurnsOf(...turns);
  });

  it.each([
    ['worked', () => Promise.resolve()],
    ['failed', () => Promise.reject(new Error('the database is down'))],
  ])('says that a turn has ended, so that the receiver gets another: it %s', async (_case, turn) => {
    deliverNext.mockReset().mockImplementation(turn);
    const queue = open();
    onTurnEnd.mockImplementation(() => {
      if (deliverNext.mock.calls.length < 3) void queue.fill([{ receiver: 'a', due: 1 }]);
    });

    await queue.fill([{ receiver: 'a', due: 1 }]);

    await eventually(() => {
      expect(deliverNext).toHaveBeenCalledTimes(3);
    });
  });

  describe('with six turns every five seconds, and as many ahead', () => {
    const slow = {
      budget: { signaturesPerSecond: 2, signaturesPerWebhook: 1 },
      aheadMs: 5_000,
    };

    const countWaiting = (): Promise<number> =>
      new Queue('zkpay-webhooks-answering', { connection: redis }).getWaitingCount();

    it('has only those waiting that start soon, as others may come first later', async () => {
      const queue = open(slow);

      await queue.fill(many(100));
      await expectTurnsOf('r0', 'r1', 'r2', 'r3', 'r4', 'r5');

      await queue.fill(many(100));
      await queue.fill(many(100));

      expect(await countWaiting()).toBe(6);
    });

    it('starts no more than that, also with two relays and more turns waiting', async () => {
      const moreAhead = { ...slow, aheadMs: 15_000 };
      const [queue] = [open(moreAhead), open(moreAhead)];
      await queue.fill(many(18));
      await expectTurnsOf('r0', 'r1', 'r2', 'r3', 'r4', 'r5');

      await wait(1_500);

      expect(started).toHaveLength(6);
      expect(await countWaiting()).toBe(12);
    });

    it('goes past receivers that have all their turns', async () => {
      const queue = open(slow);
      await queue.fill(many(6));
      await expectTurnsOf('r0', 'r1', 'r2', 'r3', 'r4', 'r5');

      await queue.fill(many(7));

      expect(await countWaiting()).toBe(1);
    });

    it('wants to choose from more receivers than can have a turn', () => {
      // LONGEST_TURN_MS = 12_000 over 5_000ms window with max 6 => ceil(6 * 12000 / 5000) = 15
      const turnsUnderWay = Math.ceil((6 * 12_000) / 5_000);

      expect(open(slow).mostReceivers).toBe(turnsUnderWay + 6);
    });
  });

  it('waits a moment when webhooks cannot be signed', async () => {
    const error = new SignatureError('Could not sign a webhook');
    deliverNext.mockReset().mockRejectedValueOnce(error).mockResolvedValue();
    const queue = open();
    await queue.fill([{ receiver: 'a', due: 1 }]);
    await eventually(() => {
      expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    });

    await queue.fill([{ receiver: 'b', due: 1 }]);
    await aMoment();

    expect(deliverNext).toHaveBeenCalledTimes(1);
  });

  it('reports a turn that fails, and goes on with the others', async () => {
    const error = new Error('the database is down');
    deliverNext.mockReset().mockRejectedValueOnce(error).mockResolvedValue();
    const queue = open();
    await queue.fill([{ receiver: 'a', due: 1 }]);
    await queue.fill([{ receiver: 'b', due: 1 }]);

    await eventually(() => {
      expect(deliverNext.mock.calls).toEqual([['a'], ['b']]);
      expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    });
  });

  it('starts no more turns once it stops, and waits for those under way', async () => {
    const queue = open();
    await queue.fill([{ receiver: 'a', due: 1 }]);
    await expectTurnsOf('a');
    const stopped = vi.fn();

    const stopping = queue.stopTurns().then(stopped);
    await queue.fill([{ receiver: 'b', due: 1 }]);
    await aMoment();
    expect(stopped).not.toHaveBeenCalled();

    end.resolve();
    await stopping;
    expect(started).toEqual(['a']);
  });

  it('waits for the turns under way, but not for Valkey when that is gone', async () => {
    const { network, url } = await UnreliableNetwork.before(REDIS_URL);
    const lostRedis = createRedisClient(url).on('error', () => {});
    const queue = open({ redis: lostRedis });
    await queue.fill([{ receiver: 'a', due: 1 }]);
    await expectTurnsOf('a');
    network.goDown();
    await eventually(() => {
      expect(lostRedis.status).not.toBe('ready');
    });
    const stopped = vi.fn();

    const stopping = queue.stopTurns().then(stopped);
    await aMoment();
    expect(stopped).not.toHaveBeenCalled();
    end.resolve();

    await stopping;
    lostRedis.disconnect();
    await network.close();
  });
});
