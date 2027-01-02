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
import { BlockQueue } from './block-queue.js';
import { BlockReader } from './block-reader.js';
import { BlockStore } from './block-store.js';
import { KnownHeaders } from './known-headers.js';
import { TransactionCheck } from './transaction-check.js';

const NETWORK = 'eip155:8453';

describe('BlockReader', () => {
  let redis: Redis;
  let blocks: BlockQueue;
  let queued: bigint[];

  beforeEach(() => {
    redis = new Redis(REDIS_URL);
    queued = [];
    blocks = new BlockQueue({
      name: 'blocks',
      redis,
      read: (height) => Promise.resolve(void queued.push(height)),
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

  it('queues a replaced block even while its height waits to be read', async () => {
    const { client: registry } = new RegistryProvider();
    const chain = new ScriptedChain(NETWORK);
    const dataSource = createAppDataSource('postgresql://unused');
    const logger = createLogger('test', { sink: () => undefined });
    const processor = new BlockProcessor({ payments: lookupOf(), logger });
    const reader = new BlockReader({
      scanner: chain,
      blocks,
      processor,
      check: new TransactionCheck({ scanner: chain, processor }),
      store: new BlockStore({ network: NETWORK, dataSource, registry }),
      known: new KnownHeaders(),
      logger,
    });
    chain.addBlocks(100n, 101n);
    await reader.read(101n);
    await blocks.add([{ number: 101n }]);
    chain.rollBackTo(100n);
    chain.addBlocks(101n, 102n);

    await reader.read(102n);
    blocks.startReading();

    await eventually(() => {
      expect(queued).toEqual([101n, 101n]);
    });
  });
});
