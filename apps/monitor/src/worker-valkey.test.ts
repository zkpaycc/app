import { setMonitorFinalBlock } from '@app/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DenseChain, type DenseTransaction } from '../../../test/dense-chain.js';
import { EvmNode } from '../../../test/evm-node.js';
import { BASE, MonitorHarness, SOLANA, step } from '../../../test/monitor-harness.js';
import { SolanaChain } from '../../../test/solana/solana-chain.js';
import type { FamilyAdapter } from './families/adapter.js';
import type { BlockFollowerWorker } from './worker.js';

/** A chain whose blocks either hold the payment or nothing. */
interface PaidChain {
  readonly adapter: FamilyAdapter;
  add(height: number, content?: 'paid'): void;
  rollBackTo(height: number): void;
  finalize(height: number): void;
}

async function createSolanaChain(harness: MonitorHarness): Promise<PaidChain> {
  const { vm } = harness;
  const deposit = await harness.createSolanaPayment();
  const paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
  const chain = new SolanaChain(SOLANA);
  chain.addBlock(99);
  return {
    adapter: harness.solanaAdapter(chain),
    add: (slot, content) => { chain.addBlock(slot, content === 'paid' ? [paid] : []); },
    rollBackTo: (slot) => { chain.rollBackTo(slot); },
    finalize: (slot) => { chain.finalizedSlot = slot; },
  };
}

async function createEvmChain(harness: MonitorHarness): Promise<PaidChain> {
  const paid: DenseTransaction = { hash: `0x${'a1'.repeat(32)}`, paid: 2_000_000n };
  const chain = new DenseChain(BASE, await harness.createBasePayment());
  return {
    adapter: harness.evmAdapter(new EvmNode(chain)),
    add: (height, content) => { chain.addBlock(height, content === 'paid' ? [paid] : []); },
    rollBackTo: (height) => { chain.rollBackTo(height); },
    finalize: (height) => { chain.final = height; },
  };
}

describe.each([
  ['Solana', createSolanaChain],
  ['EVM', createEvmChain],
])('BlockFollowerWorker on %s when Valkey and Postgres disagree', (_, createChain) => {
  let harness: MonitorHarness;
  let chain: PaidChain;
  let worker: BlockFollowerWorker;

  beforeAll(async () => {
    harness = await MonitorHarness.create();
  });

  beforeEach(async () => {
    await harness.reset();
    chain = await createChain(harness);
    addBlocks(100, 104);
    chain.finalize(100);
    worker = await harness.startWorker(chain.adapter);
    await worker.stepOnce();
  });

  afterAll(async () => {
    await harness.close();
  });

  function addBlocks(from: number, to: number): void {
    for (let height = from; height <= to; height += 1) chain.add(height);
  }

  async function restart(): Promise<void> {
    await worker.stop();
    worker = await harness.startWorker(chain.adapter);
  }

  async function expectPaidAt(block: string): Promise<void> {
    expect(await harness.transfers()).toMatchObject([{ status: 'confirmed', block }]);
    expect(await harness.payment()).toMatchObject({ status: 'paid' });
    expect(worker.haltReason).toBeNull();
    await worker.stop();
  }

  it('finds a payment that a reorg moved below it after a failover to an older copy', async () => {
    const restoreOldCopy = await harness.copyValkey();
    addBlocks(105, 109);
    chain.add(110, 'paid');
    await worker.stepOnce();

    await restoreOldCopy();
    chain.rollBackTo(104);
    chain.add(105, 'paid');
    addBlocks(106, 112);
    chain.finalize(108);
    await step(worker, 2);
    chain.finalize(112);
    await step(worker, 2);

    await expectPaidAt('105');
  });

  it('does not take a final hash from another version for the block it moved to', async () => {
    addBlocks(105, 110);
    await worker.stepOnce();
    await harness.moveCursorWithOlderImage(chain.adapter.network, { final: 103 });
    chain.rollBackTo(105);
    chain.add(106, 'paid');
    addBlocks(107, 112);
    await harness.redis.flushdb();

    await step(worker, 2);
    chain.finalize(112);
    await step(worker, 2);

    await expectPaidAt('106');
  });

  it('writes no key under zkpay:mon:, where older versions keep theirs', async () => {
    expect(await harness.redis.keys('zkpay:mon*')).not.toEqual([]);
    expect(await harness.redis.keys('zkpay:mon:*')).toEqual([]);
  });

  it('reads the blocks since the last checkpoint again after a restart, and only those', async () => {
    await worker.stop();
    worker = await harness.startWorker(chain.adapter, { checkpointIntervalBlocks: 4 });
    chain.finalize(101);
    await worker.stepOnce();
    addBlocks(105, 109);
    await worker.stepOnce();
    expect(worker.metrics.blocksIngested).toBe(5);
    chain.rollBackTo(108);
    chain.add(109, 'paid');
    chain.add(110);
    chain.finalize(110);

    await restart();
    await worker.stepOnce();

    expect(worker.metrics).toMatchObject({ blocksIngested: 2, reorgCount: 0 });
    await expectPaidAt('109');
  });

  it('takes its position from Postgres after another worker had the lease', async () => {
    const other = await harness.startWorker(chain.adapter, { holderId: 'other' });
    await harness.redis.del(`zkpay:lease:monitor:${chain.adapter.network}`);
    chain.rollBackTo(103);
    addBlocks(104, 105);
    chain.finalize(105);
    await other.stepOnce();
    await other.stop();
    chain.add(106, 'paid');
    chain.finalize(106);

    await worker.stepOnce();

    expect(worker.metrics).toMatchObject({ blocksIngested: 6, reorgCount: 0 });
    await expectPaidAt('106');
  });

  it('ignores a final block that Valkey knows for another height', async () => {
    await setMonitorFinalBlock(harness.redis, chain.adapter.network, { number: '99', hash: '0xdead' });
    await restart();
    chain.rollBackTo(100);
    chain.add(101, 'paid');
    addBlocks(102, 105);
    await harness.redis.del(`zkpay:monitor:ring:${chain.adapter.network}`);

    await step(worker, 2);
    chain.finalize(105);
    await worker.stepOnce();

    await expectPaidAt('101');
  });

  describe('after a rollback to an image that keeps its cursor elsewhere', () => {
    it('reads a payment again that is above the block the older image read last', async () => {
      chain.add(105, 'paid');
      addBlocks(106, 108);
      await worker.stepOnce();
      await harness.moveCursorWithOlderImage(chain.adapter.network, { tip: 102 });

      await restart();
      await worker.stepOnce();
      chain.finalize(108);
      await worker.stepOnce();

      await expectPaidAt('105');
    });

    it('finds a payment that a reorg moved down to a block the older image did not read', async () => {
      addBlocks(105, 108);
      chain.add(109, 'paid');
      await worker.stepOnce();
      chain.rollBackTo(104);
      chain.add(105, 'paid');
      addBlocks(106, 112);
      await harness.moveCursorWithOlderImage(chain.adapter.network, { tip: 104 });

      await restart();
      await worker.stepOnce();
      chain.finalize(112);
      await step(worker, 2);

      await expectPaidAt('105');
    });

    it('reads no block again that was final before', async () => {
      chain.finalize(104);
      await worker.stepOnce();
      await harness.moveCursorWithOlderImage(chain.adapter.network, { tip: 102 });
      chain.add(105, 'paid');
      chain.finalize(105);

      await restart();
      await step(worker, 2);

      expect(worker.metrics.blocksIngested).toBe(1);
      await expectPaidAt('105');
    });
  });

  it('goes on from the final block when it stands at that height on a dead fork', async () => {
    chain.finalize(104);
    await worker.stepOnce();
    await harness.dataSource.query("UPDATE monitor_cursors SET tip_hash = '0xdead'");
    chain.add(105, 'paid');
    chain.finalize(105);

    await step(worker, 2);

    await expectPaidAt('105');
  });
});
