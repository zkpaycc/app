import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrashingStore } from '../../../test/crashing-store.js';
import { DenseChain, type DenseTransaction } from '../../../test/dense-chain.js';
import { BASE, MonitorHarness, step } from '../../../test/monitor-harness.js';
import type { BlockFollowerWorker, BlockFollowerWorkerOptions } from './worker.js';

vi.setConfig({ testTimeout: 120_000 });

const PAID: DenseTransaction = { hash: '0xpaid', paid: 2_000_000n };
const MAX_CALLS = 200;

interface Scenario {
  readonly what: string;
  readonly options?: Partial<BlockFollowerWorkerOptions>;
  /** Leaves the chain in a state where the next pass does it. */
  readonly prepare: (chain: DenseChain, worker: BlockFollowerWorker) => Promise<void>;
  /** The block that holds the payment in the end. */
  readonly paidIn: string;
  /** The warning that is the only record of what the pass left out. */
  readonly record?: string;
  /** Fails when the pass did something else. */
  readonly check: (harness: MonitorHarness, worker: BlockFollowerWorker) => void;
}

function addBlocks(chain: DenseChain, from: number, to: number): void {
  for (let height = from; height <= to; height += 1) chain.addBlock(height);
}

const SCENARIOS: Scenario[] = [
  {
    what: 'reads a payment',
    paidIn: '101',
    prepare: (chain) => {
      chain.addBlock(101, [PAID]);
      chain.addBlock(102);
      return Promise.resolve();
    },
    check: (_, { metrics }) => { expect(metrics.transfersDetected).toBe(1); },
  },
  {
    what: 'rewinds',
    paidIn: '101',
    prepare: async (chain, worker) => {
      chain.addBlock(101);
      chain.addBlock(102, [PAID]);
      addBlocks(chain, 103, 104);
      await worker.stepOnce();
      chain.rollBackTo(100);
      chain.addBlock(101, [PAID]);
      addBlocks(chain, 102, 105);
    },
    check: (_, { metrics }) => { expect(metrics.reorgCount).toBe(1); },
  },
  {
    what: 'skips a block',
    record: 'monitor_block_skipped',
    paidIn: '103',
    options: { maxBlockRetries: 1 },
    prepare: (chain) => {
      addBlocks(chain, 101, 102);
      chain.addBlock(103, [PAID]);
      chain.unreadable.add(102);
      return Promise.resolve();
    },
    check: (harness) => { expect(harness.skippedBlocks()).toContain('102-102'); },
  },
  {
    what: 'confirms a payment',
    paidIn: '101',
    prepare: async (chain, worker) => {
      chain.addBlock(101, [PAID]);
      addBlocks(chain, 102, 103);
      await worker.stepOnce();
      chain.final = 102;
    },
    check: (_, { metrics }) => { expect(metrics.transfersConfirmed).toBe(1); },
  },
  {
    what: 'jumps ahead',
    record: 'monitor_jumped_ahead',
    paidIn: '101',
    options: { maxBlocksBehind: 5n },
    prepare: async (chain, worker) => {
      chain.addBlock(101, [PAID]);
      await worker.stepOnce();
      addBlocks(chain, 102, 120);
    },
    check: (harness) => { expect(harness.warnings('monitor_jumped_ahead')).not.toEqual([]); },
  },
];

describe.each(SCENARIOS)('BlockFollowerWorker when a pass that $what', ({ options, paidIn, record, prepare, check }) => {
  let harness: MonitorHarness;
  let chain: DenseChain;
  let store: CrashingStore;
  let worker: BlockFollowerWorker;

  beforeAll(async () => {
    harness = await MonitorHarness.create();
  });

  beforeEach(async () => {
    await startAgain();
  });

  afterAll(async () => {
    await harness.close();
  });

  async function startAgain(): Promise<void> {
    await harness.reset();
    chain = new DenseChain(BASE, await harness.createBasePayment());
    chain.addBlock(100);
    chain.final = 100;
    worker = await newWorker();
    await worker.stepOnce();
    await prepare(chain, worker);
  }

  function newWorker(): Promise<BlockFollowerWorker> {
    store = new CrashingStore(harness.dataSource, harness.redis);
    const { dataSource, redis } = store;
    return harness.startWorker(chain, { ...options, dataSource, redis });
  }

  async function expectRecovery(): Promise<void> {
    await step(worker, 2);
    const { tip } = chain.snapshot();
    chain.final = tip;
    await step(worker, 2);

    expect(worker.haltReason).toBeNull();
    expect(await harness.payment()).toMatchObject({ status: 'paid' });
    expect(await harness.transfers()).toMatchObject([{ status: 'confirmed', block: paidIn }]);
    expect(
      await harness.dataSource.query(
        'SELECT tip_block::int AS tip, final_block::int AS final FROM monitor_cursors',
      ),
    ).toEqual([{ tip, final: tip }]);
    if (record !== undefined) expect(harness.warnings(record)).not.toEqual([]);
  }

  it('is not disturbed', async () => {
    await worker.stepOnce();
    check(harness, worker);
  });

  it('dies at any point, goes on after a restart', async () => {
    for (let calls = 1; calls <= MAX_CALLS; calls += 1) {
      store.dieAfter(calls);
      await worker.stepOnce().catch(() => undefined);
      if (!store.isDead) return;
      worker = await newWorker();
      await expectRecovery();
      await startAgain();
    }
    expect.unreachable('The pass never got to its end');
  });

  it('loses the connection at any point, goes on with the next pass', async () => {
    for (let calls = 1; calls <= MAX_CALLS; calls += 1) {
      store.disconnectAfter(calls);
      await worker.stepOnce().catch(() => undefined);
      const isOver = !store.hasLostConnection;
      store.disconnectAfter(Infinity);
      if (isOver) return;
      await expectRecovery();
      await startAgain();
    }
    expect.unreachable('The pass never got to its end');
  });
});
