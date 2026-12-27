import { RegistryProvider } from '@app/chain';
import { createAppDataSource } from '@app/db';
import { createLogger } from '@app/domain';
import { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../../../../test/eventually.js';
import { lookupOf } from '../../../../test/payment-lookup.js';
import { ScriptedChain } from '../../../../test/scripted-chain.js';
import { REDIS_URL } from '../../../../test/stores.js';
import { BlockProcessor } from './block-processor.js';
import { BlockQueue, type QueuedBlock } from './block-queue.js';
import { BlockReader } from './block-reader.js';
import { BlockStore } from './block-store.js';
import { KnownHeaders } from './known-headers.js';

const NETWORK = 'eip155:8453';

describe('BlockReader', () => {
  let redis: Redis;
  let blocks: BlockQueue;
  let queued: QueuedBlock[];

  beforeEach(() => {
    redis = new Redis(REDIS_URL);
    queued = [];
    blocks = new BlockQueue({
      name: 'blocks',
      redis,
      read: (block) => Promise.resolve(void queued.push(block)),
      onGivenUp: () => undefined,
      onError: () => undefined,
    });
  });

  afterEach(async () => {
    await blocks.stopReading();
    await blocks.close();
    await redis.flushdb();
    await redis.quit();
  });

  it('queues a replaced block by the hash that the next one names', async () => {
    const { client: registry } = new RegistryProvider();
    const chain = new ScriptedChain(NETWORK);
    const dataSource = createAppDataSource('postgresql://unused');
    const logger = createLogger('test', { sink: () => undefined });
    const reader = new BlockReader({
      scanner: chain,
      blocks,
      traces: undefined,
      processor: new BlockProcessor({ payments: lookupOf(), logger }),
      store: new BlockStore({ network: NETWORK, dataSource, registry }),
      known: new KnownHeaders(),
      logger,
    });
    chain.addBlocks(100n, 101n);
    await reader.read(101n);
    chain.rollBackTo(100n);
    chain.addBlocks(101n, 102n);

    await reader.read(102n);
    blocks.startReading();

    const { header } = await chain.readBlock(102n);
    await eventually(() => {
      expect(queued).toEqual([{ number: 101n, hash: header.parentHash }]);
    });
  });
});
