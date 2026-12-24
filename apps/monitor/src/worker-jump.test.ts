import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DenseChain, type DenseTransaction } from '../../../test/dense-chain.js';
import { BASE, MonitorHarness, step } from '../../../test/monitor-harness.js';
import type { BlockFollowerWorker } from './worker.js';

const PAID: DenseTransaction = { hash: '0xpaid', paid: 2_000_000n };

describe('BlockFollowerWorker too far behind the tip', () => {
  let harness: MonitorHarness;
  let chain: DenseChain;
  let worker: BlockFollowerWorker;

  beforeAll(async () => {
    harness = await MonitorHarness.create();
  });

  beforeEach(async () => {
    await harness.reset();
    chain = new DenseChain(BASE, await harness.createBasePayment());
    chain.addBlock(100);
    chain.final = 100;
    worker = await newWorker();
    await worker.stepOnce();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await worker.stop();
  });

  afterAll(async () => {
    await harness.close();
  });

  const newWorker = (): Promise<BlockFollowerWorker> =>
    harness.startWorker(chain, { maxBlocksBehind: 200n });

  function addBlocks(from: number, to: number): void {
    for (let height = from; height <= to; height += 1) chain.addBlock(height);
  }

  async function restart(): Promise<void> {
    await worker.stop();
    worker = await newWorker();
  }

  const readCursor = async (): Promise<object | undefined> => {
    const [cursor] = await harness.dataSource.query<object[]>(
      'SELECT tip_block::int AS tip, final_block::int AS final FROM monitor_cursors',
    );
    return cursor;
  };

  const jumped = (from_block: string, to_block: string, tip_block: string): object => ({
    network: BASE,
    from_block,
    to_block,
    tip_block,
  });

  it('reads every block while it is no further behind than the limit', async () => {
    addBlocks(101, 300);
    await step(worker, 4);
    expect(worker.metrics).toMatchObject({ blocksIngested: 201, tipLagBlocks: 0 });
    expect(harness.warnings('monitor_jumped_ahead')).toEqual([]);
  });

  it('allows 1,000 blocks unless told otherwise', async () => {
    await worker.stop();
    worker = await harness.startWorker(chain);
    addBlocks(101, 1_100);
    await worker.stepOnce();
    expect(harness.warnings('monitor_jumped_ahead')).toEqual([]);

    addBlocks(1_101, 1_151);
    await worker.stepOnce();
    expect(harness.warnings('monitor_jumped_ahead')).toEqual([jumped('101', '151', '1151')]);
  });

  it('leaves out the oldest blocks after a long stop and names them once', async () => {
    await worker.stop();
    addBlocks(101, 400);
    worker = await newWorker();

    await step(worker, 4);

    expect(worker.metrics).toMatchObject({ blocksIngested: 200, tipLagBlocks: 0 });
    expect(harness.warnings('monitor_jumped_ahead')).toEqual([jumped('101', '200', '400')]);
  });

  it('jumps again when it falls behind while it runs', async () => {
    addBlocks(101, 301);
    await worker.stepOnce();
    addBlocks(302, 501);
    await worker.stepOnce();
    expect(harness.warnings('monitor_jumped_ahead')).toEqual([
      jumped('101', '101', '301'),
      jumped('102', '301', '501'),
    ]);
  });

  it('names the blocks it read above the last final one too, as a reorg may have replaced them', async () => {
    addBlocks(101, 110);
    chain.final = 105;
    await worker.stepOnce();
    chain.rollBackTo(105);
    addBlocks(106, 107);
    chain.addBlock(108, [PAID]);
    addBlocks(109, 400);
    chain.final = 400;
    await step(worker, 4);
    expect(harness.warnings('monitor_jumped_ahead')).toEqual([jumped('106', '200', '400')]);
    expect(await harness.transfers()).toEqual([]);

    await worker.rescanRange(106n, 200n);

    expect(await harness.payment()).toMatchObject({ status: 'paid' });
  });

  it('jumps past a block that nobody can read and that it may not skip', async () => {
    await worker.stop();
    worker = await harness.startWorker(chain, { maxBlocksBehind: 200n, maxBlockRetries: Infinity });
    chain.unreadable.add(101);
    addBlocks(101, 300);
    await step(worker, 3);
    expect(worker.metrics.tipLagBlocks).toBe(200);

    addBlocks(301, 301);
    await step(worker, 4);

    expect(worker.metrics.tipLagBlocks).toBe(0);
  });

  it('does not trust a tip when no block near it can be read', async () => {
    addBlocks(101, 110);
    const far = { ...chain.snapshot(), tip: 9_000 };
    chain.answersFrom = (request) => (request === 'tip' ? far : undefined);

    await worker.stepOnce();

    expect(harness.warnings('monitor_jumped_ahead')).toEqual([]);
    expect(await readCursor()).toEqual({ tip: 110, final: 100 });
  });

  it('takes the final height along, so that nothing skipped waits for proof', async () => {
    addBlocks(101, 400);
    chain.fails = (request) => request === 'finalBlockHash';
    await worker.stepOnce();
    expect(await readCursor()).toEqual({ tip: 250, final: 200 });

    chain.fails = () => false;
    await step(worker, 3);
    chain.final = 400;
    await worker.stepOnce();
    expect(await readCursor()).toEqual({ tip: 400, final: 400 });
    expect(worker.metrics.finalLagBlocks).toBe(0);
  });

  it('keeps a higher final height when it does not jump', async () => {
    addBlocks(101, 180);
    chain.final = 180;
    await step(worker, 2);
    addBlocks(181, 380);
    chain.fails = (request) => request === 'fetchWindow';
    await worker.stepOnce();
    expect(await readCursor()).toEqual({ tip: 180, final: 180 });
  });

  it('goes back no further than where it landed when a reorg goes deeper', async () => {
    addBlocks(101, 400);
    await step(worker, 4);
    chain.rollBackTo(150);
    addBlocks(151, 350);
    chain.addBlock(351, [PAID]);
    addBlocks(352, 402);

    await step(worker, 5);
    chain.final = 402;
    await worker.stepOnce();

    expect(worker.haltReason).toBeNull();
    expect(worker.metrics.reorgCount).toBe(1);
    expect(await harness.payment()).toMatchObject({ status: 'paid' });
  });

  it('leaves the skipped blocks to an operator', async () => {
    addBlocks(101, 149);
    chain.addBlock(150, [PAID]);
    addBlocks(151, 400);
    chain.final = 390;
    await step(worker, 4);
    expect(await harness.transfers()).toEqual([]);

    await worker.rescanRange(101n, 200n);

    expect(await harness.payment()).toMatchObject({ status: 'paid' });
  });

  it('jumps when a stream delivers a block too far ahead', async () => {
    addBlocks(101, 400);
    const [frame] = await chain.fetchWindow(400n, 400n);
    if (!frame) throw new Error('No block was read');

    await worker.ingestStreamedFrame(frame);
    expect(await readCursor()).toEqual({ tip: 100, final: 100 });

    await step(worker, 4);
    expect(worker.metrics.tipLagBlocks).toBe(0);
    expect(harness.warnings('monitor_jumped_ahead')).toEqual([jumped('101', '200', '400')]);
  });

  describe('with a payment seen before the blocks it leaves out', () => {
    beforeEach(async () => {
      chain.addBlock(101, [PAID]);
      await worker.stepOnce();
      expect(await harness.payment()).toMatchObject({ status: 'seen' });
    });

    it('confirms it by the proof of its own block', async () => {
      addBlocks(102, 400);
      await restart();
      chain.final = 150;

      await worker.stepOnce();

      expect(await harness.payment()).toMatchObject({ status: 'paid' });
      expect(await readCursor()).toEqual({ tip: 250, final: 200 });
    });

    it('does not confirm it without a proof', async () => {
      addBlocks(102, 400);
      chain.final = 400;
      chain.fails = (request, height) => request === 'finalBlockHash' && height === 101;
      await step(worker, 5);
      expect(await harness.payment()).toMatchObject({ status: 'seen' });
      expect(await readCursor()).toEqual({ tip: 400, final: 400 });

      chain.fails = () => false;
      await worker.stepOnce();
      expect(await harness.payment()).toMatchObject({ status: 'paid' });
    });

    it('drops it when its block was replaced', async () => {
      chain.rollBackTo(100);
      addBlocks(101, 400);
      chain.final = 150;

      await step(worker, 5);

      expect(await harness.transfers()).toMatchObject([{ status: 'dropped' }]);
      expect(await harness.payment()).toMatchObject({ status: 'waiting' });
      expect(worker.metrics).toMatchObject({ reorgCount: 1, tipLagBlocks: 0 });
    });

    it('finds it again when a reorg moved it into a block that was read', async () => {
      chain.rollBackTo(100);
      addBlocks(101, 299);
      chain.addBlock(300, [PAID]);
      addBlocks(301, 400);
      chain.final = 150;

      await step(worker, 6);
      chain.final = 400;
      await step(worker, 2);

      expect(await harness.transfers()).toMatchObject([{ status: 'confirmed', block: '300' }]);
    });
  });

  describe('with a payment seen at the tip while the final head is further behind than the limit', () => {
    beforeEach(async () => {
      await worker.stop();
      worker = await harness.startWorker(chain, { maxBlocksBehind: 200n, reorgWindow: 5 });
      addBlocks(101, 179);
      chain.addBlock(180, [PAID]);
      addBlocks(181, 280);
      await step(worker, 4);
      addBlocks(281, 400);
      await step(worker, 3);
      expect(worker.metrics.tipLagBlocks).toBe(0);
      expect(harness.warnings('monitor_jumped_ahead')).toEqual([]);
    });

    function replaceBlocksAbove(height: number): void {
      chain.rollBackTo(height);
      addBlocks(height + 1, 402);
    }

    async function expectPaidOnceFinal(): Promise<void> {
      expect(await harness.payment()).toMatchObject({ status: 'seen' });
      chain.final = 402;
      await step(worker, 6);
      expect(await harness.transfers()).toMatchObject([{ status: 'confirmed', block: '180' }]);
      expect(await harness.payment()).toMatchObject({ status: 'paid' });
      expect(worker.metrics).toMatchObject({ tipLagBlocks: 0, finalLagBlocks: 0 });
    }

    it('keeps it through a reorg after Valkey lost the recent blocks', async () => {
      await harness.redis.flushdb();
      replaceBlocksAbove(399);

      await step(worker, 6);

      expect(harness.warnings('monitor_jumped_ahead')).toEqual([jumped('101', '202', '402')]);
      await expectPaidOnceFinal();
    });

    it('keeps it through a reorg deeper than the window', async () => {
      replaceBlocksAbove(390);
      await step(worker, 6);
      await expectPaidOnceFinal();
    });

    it('keeps it through a reorg right above a skipped block', async () => {
      chain.unreadable.add(401);
      addBlocks(401, 402);
      await step(worker, 3);
      expect(harness.skippedBlocks()).toEqual(['401-401']);
      chain.rollBackTo(401);
      addBlocks(402, 403);

      await step(worker, 6);

      await expectPaidOnceFinal();
    });

    it('keeps it when a proof shows that a later block was replaced', async () => {
      chain.addBlock(401, [{ hash: '0xother', paid: 1_000_000n }]);
      await worker.stepOnce();
      await harness.redis.flushdb();
      chain.rollBackTo(400);
      addBlocks(401, 402);
      chain.answersFrom = (request) =>
        request === 'finalHead' ? { ...chain.snapshot(), final: 401 } : undefined;
      chain.fails = (request, height) => request === 'finalBlockHash' && height === 180;

      await step(worker, 6);

      chain.answersFrom = () => undefined;
      chain.fails = () => false;
      chain.final = 402;
      await step(worker, 6);
      expect(await harness.transfers()).toMatchObject([
        { status: 'confirmed', block: '180' },
        { status: 'dropped', block: '401' },
      ]);
    });

    async function advanceTipTo(height: number, finalLag: number): Promise<void> {
      for (let next = 403; next <= height; next += 1) {
        chain.addBlock(next);
        chain.final = Math.max(100, next - finalLag);
        await step(worker, 2);
      }
      chain.final = height;
      await step(worker, 6);
    }

    it('follows it into a later block when a reorg goes deeper than the limit', async () => {
      chain.rollBackTo(150);
      addBlocks(151, 209);
      chain.addBlock(210, [PAID]);
      addBlocks(211, 402);
      await step(worker, 6);

      await advanceTipTo(430, 240);

      expect(await harness.transfers()).toMatchObject([{ status: 'confirmed', block: '210' }]);
      expect(await harness.payment()).toMatchObject({ status: 'paid' });
    });

    it('follows it into a later block when the write that goes back fails', async () => {
      const moved: DenseTransaction = { hash: '0xmoved', paid: 1_000_000n };
      chain.addBlock(401, [moved]);
      await worker.stepOnce();
      await harness.redis.flushdb();
      chain.rollBackTo(400);
      chain.addBlock(401);
      chain.addBlock(402, [moved]);
      vi.spyOn(harness.dataSource, 'transaction').mockRejectedValueOnce(new Error('Connection lost'));
      await expect(worker.stepOnce()).rejects.toThrow('Connection lost');
      await step(worker, 6);

      await advanceTipTo(640, 240);

      expect(await harness.transfers()).toMatchObject([
        { status: 'confirmed', block: '180' },
        { status: 'confirmed', block: '402' },
      ]);
    });

    it('goes back only once a block near the tip can be read', async () => {
      await harness.redis.flushdb();
      replaceBlocksAbove(399);
      chain.fails = (request, height) => request === 'fetchWindow' && [203, 402].includes(height);
      await step(worker, 3);
      expect(await readCursor()).toEqual({ tip: 400, final: 100 });

      chain.fails = () => false;
      await step(worker, 6);

      await expectPaidOnceFinal();
    });
  });
});
