import { setImmediate } from 'node:timers/promises';
import { Client } from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { DenseChain, type DenseTransaction } from '../../../test/dense-chain.js';
import { EvmNode, type EvmRequest } from '../../../test/evm-node.js';
import { BASE, MonitorHarness, SOLANA, step } from '../../../test/monitor-harness.js';
import { SolanaChain, repeatTransaction } from '../../../test/solana/solana-chain.js';
import type { FamilyAdapter } from './families/adapter.js';
import type { BlockFollowerWorker, BlockFollowerWorkerOptions } from './worker.js';

const PAID: DenseTransaction = { hash: `0x${'a1'.repeat(32)}`, paid: 2_000_000n };

describe('BlockFollowerWorker when nodes fall short', () => {
  let harness: MonitorHarness;
  let chain: DenseChain;
  let worker: BlockFollowerWorker;

  const warnings = (message: string): object[] => harness.warnings(message);

  beforeAll(async () => {
    harness = await MonitorHarness.create();
  });

  beforeEach(async () => {
    await harness.reset();
    chain = new DenseChain(BASE, await harness.createBasePayment());
    chain.addBlock(100);
    chain.final = 100;
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await worker.stop();
  });

  afterAll(async () => {
    await harness.close();
  });

  const start = (
    adapter: FamilyAdapter,
    options: Partial<BlockFollowerWorkerOptions> = {},
  ): Promise<BlockFollowerWorker> => harness.startWorker(adapter, options);

  function addBlocks(from: number, to: number): void {
    for (let height = from; height <= to; height += 1) chain.addBlock(height);
  }

  /** Replaces every block above `height` by a longer chain. */
  function forkAbove(height: number, tip: number): void {
    chain.rollBackTo(height);
    addBlocks(height + 1, tip);
  }

  describe('with 80 blocks above the final one and a reorg of the last two', () => {
    async function readThenFork(adapter: FamilyAdapter): Promise<void> {
      addBlocks(101, 180);
      worker = await start(adapter);
      await step(worker, 2);
      expect(worker.metrics.tipLagBlocks).toBe(0);
      forkAbove(178, 183);
    }

    async function expectRecovery(): Promise<void> {
      await step(worker, 3);
      expect(worker.haltReason).toBeNull();
      expect(worker.metrics).toMatchObject({ reorgCount: 1, tipLagBlocks: 0 });
    }

    it.each([
      ['one provider that throttles', ['first']],
      ['two providers that throttle', ['first', 'second']],
    ])('waits for %s', async (_, providers) => {
      const node = new EvmNode(chain);
      await readThenFork(harness.evmAdapter(node, node.pool(providers)));
      node.throttles = ({ method, subject }) =>
        method === 'eth_getBlockByNumber' && Number(subject) <= 180;

      for (let pass = 0; pass < 3; pass += 1) await worker.stepOnce().catch(() => undefined);
      expect(worker.haltReason).toBeNull();
      expect(worker.metrics.reorgCount).toBe(0);

      node.throttles = () => false;
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
      await expectRecovery();
    });

    it('waits while header reads throw', async () => {
      await readThenFork(chain);
      let headerReads = 0;
      chain.fails = (request) => {
        if (request === 'block') headerReads += 1;
        return request === 'block';
      };
      await worker.stepOnce();
      expect(headerReads).toBe(65);
      await step(worker, 2);
      expect(worker.haltReason).toBeNull();

      chain.fails = () => false;
      await expectRecovery();
    });

    it('does not count headers that cannot be read as replaced blocks', async () => {
      addBlocks(101, 180);
      worker = await start(chain);
      await step(worker, 2);
      forkAbove(130, 183);
      chain.fails = (request, height) => request === 'block' && height > 150 && height % 2 === 0;

      await step(worker, 3);

      expect(worker.haltReason).toBeNull();
      expect(worker.metrics).toMatchObject({ reorgCount: 1, tipLagBlocks: 0 });
    });

    it('waits while the node does not know the headers', async () => {
      await readThenFork(chain);
      const nothing = { blocks: new Map(), tip: 183, final: 100 };
      chain.answersFrom = (request) => (request === 'block' ? nothing : undefined);
      await step(worker, 3);
      expect(worker.haltReason).toBeNull();

      chain.answersFrom = () => undefined;
      await expectRecovery();
    });

    it('waits while headers come from a node that is 80 blocks behind', async () => {
      const behind = chain.snapshot();
      await readThenFork(chain);
      chain.answersFrom = (request) => (request === 'block' ? behind : undefined);
      await step(worker, 3);
      expect(worker.haltReason).toBeNull();

      chain.answersFrom = () => undefined;
      await step(worker, 3);
      expect(worker.haltReason).toBeNull();
      expect(worker.metrics.tipLagBlocks).toBe(0);
    });
  });

  it('goes back to the last final block when a reorg is deeper than its window', async () => {
    chain.addBlock(101);
    addBlocks(102, 180);
    worker = await start(chain);
    await step(worker, 2);
    chain.rollBackTo(100);
    chain.addBlock(101, [PAID]);
    addBlocks(102, 182);
    const headers: number[] = [];
    chain.fails = (request, height) => {
      if (request === 'block') headers.push(height);
      return false;
    };

    await step(worker, 3);

    expect(headers).toHaveLength(65);
    expect(worker.haltReason).toBeNull();
    expect(worker.metrics).toMatchObject({ reorgCount: 1, tipLagBlocks: 0 });
    expect(await harness.payment()).toMatchObject({ status: 'seen' });
  });

  it('confirms nothing by a height that another node of the provider answers from a dead fork', async () => {
    const node = new EvmNode(chain);
    chain.addBlock(101, [PAID]);
    addBlocks(102, 108);
    const dead = chain.snapshot();
    worker = await start(harness.evmAdapter(node));
    await worker.stepOnce();
    forkAbove(100, 108);
    chain.final = 108;
    node.answersFrom = ({ subject }) => (subject === 'safe' ? undefined : dead);

    await step(worker, 3);

    expect(await harness.payment()).not.toMatchObject({ status: 'paid' });
  });

  it('confirms no payment below a skipped block by such an answer either', async () => {
    const node = new EvmNode(chain);
    chain.addBlock(101, [PAID]);
    addBlocks(102, 103);
    const dead = chain.snapshot();
    node.misses = ({ subject }) => subject === '0x66';
    worker = await start(harness.evmAdapter(node));
    await step(worker, 2);
    forkAbove(100, 108);
    chain.final = 108;
    node.answersFrom = ({ subject }) => (subject === '0x65' ? dead : undefined);
    await step(worker, 5);
    expect(harness.skippedBlocks()).toContain('102-102');
    expect(await harness.payment()).not.toMatchObject({ status: 'paid' });

    node.answersFrom = () => undefined;
    node.misses = () => false;
    await step(worker, 3);
    expect(await harness.payment()).toMatchObject({ status: 'waiting' });
    expect(worker.metrics.finalLagBlocks).toBe(0);
  });

  it('proves the final head with the request that found it', async () => {
    const node = new EvmNode(chain);
    chain.addBlock(101, [PAID]);
    addBlocks(102, 104);
    chain.final = 103;
    worker = await start(harness.evmAdapter(node));

    await worker.stepOnce();

    expect(await harness.payment()).toMatchObject({ status: 'paid' });
    expect(node.requests.filter(({ subject }) => subject === 'safe')).toHaveLength(1);
    expect(node.requests.filter(({ subject }) => subject === '0x67')).toHaveLength(2);
  });

  it('goes on reading while an EVM node refuses every proof', async () => {
    const node = new EvmNode(chain);
    chain.addBlock(101, [PAID]);
    addBlocks(102, 103);
    node.misses = ({ subject }) => subject === '0x66';
    worker = await start(harness.evmAdapter(node, node.pool(['node'], 30_000)));
    await step(worker, 2);
    expect(harness.skippedBlocks()).toEqual(['102-102']);

    node.fails = ({ subject, isHeader }) => isHeader && subject !== 'safe';
    chain.final = 103;
    await step(worker, 25);
    chain.addBlock(104);
    await worker.stepOnce();

    expect(worker.metrics.tipLagBlocks).toBe(0);
    expect(await harness.payment()).toMatchObject({ status: 'seen' });
  });

  it('names all blocks since the last final one when Valkey lost the one below a skipped block', async () => {
    worker = await start(chain);
    chain.addBlock(101);
    await worker.stepOnce();
    await harness.redis.flushdb();
    chain.rollBackTo(100);
    chain.addBlock(101, [PAID]);
    addBlocks(102, 104);
    chain.unreadable.add(102);

    await step(worker, 3);
    expect(harness.skippedBlocks()).toEqual(['101-102']);

    chain.final = 104;
    await worker.rescanRange(101n, 101n);
    expect(await harness.payment()).toMatchObject({ status: 'paid' });
  });

  it('says why no node can prove a block on the fifth pass and every tenth, and starts over once one could', async () => {
    const unproven = (block: string, consecutive_passes: number): object => ({
      network: BASE,
      block,
      error: 'HTTP 503',
      consecutive_passes,
    });
    worker = await start(chain);
    chain.addBlock(101, [PAID]);
    chain.addBlock(102);
    chain.final = 102;
    chain.fails = (request) => request === 'finalBlockHash';
    await step(worker, 10);
    expect(await harness.payment()).toMatchObject({ status: 'seen' });
    expect(warnings('monitor_blocks_unproven')).toEqual([unproven('101', 5), unproven('101', 10)]);

    chain.fails = () => false;
    await worker.stepOnce();
    expect(await harness.payment()).toMatchObject({ status: 'paid' });

    chain.addBlock(103);
    chain.final = 103;
    chain.fails = (request) => request === 'finalBlockHash';
    await step(worker, 4);
    expect(warnings('monitor_blocks_unproven')).toHaveLength(2);
    await worker.stepOnce();
    expect(warnings('monitor_blocks_unproven').slice(2)).toEqual([unproven('103', 5)]);
  });

  it('goes on reading while the final head is unknown, and confirms nothing', async () => {
    const node = new EvmNode(chain);
    node.fails = ({ subject }) => subject === 'safe';
    worker = await start(harness.evmAdapter(node, node.pool(['node'], 30_000)));
    chain.addBlock(101, [PAID]);
    for (let height = 102; height <= 125; height += 1) {
      chain.addBlock(height);
      await worker.stepOnce();
      expect(worker.metrics.tipLagBlocks).toBe(0);
    }
    expect(await harness.payment()).toMatchObject({ status: 'seen' });
    expect(warnings('monitor_final_head_unread')).not.toEqual([]);

    chain.final = 125;
    node.fails = () => false;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    await worker.stepOnce();
    expect(await harness.payment()).toMatchObject({ status: 'paid' });
  });

  it('goes on reading Solana while the final head is unknown', async () => {
    const solana = new SolanaChain(SOLANA);
    for (const slot of [99, 100]) solana.addBlock(slot);
    solana.fails = ({ method, params }) =>
      method === 'getSlot' && (params[0] as { commitment: string }).commitment === 'finalized';
    worker = await start(harness.solanaAdapter(solana, solana.pool([], 30_000)));
    for (let slot = 101; slot <= 125; slot += 1) {
      solana.addBlock(slot);
      await worker.stepOnce();
      expect(worker.metrics.tipLagBlocks).toBe(0);
    }
  });

  it('asks the next provider when the first one has no final head', async () => {
    const node = new EvmNode(chain);
    chain.addBlock(101, [PAID]);
    chain.final = 101;
    node.misses = ({ provider, subject }) => provider === 'first' && subject === 'safe';
    const pool = node.pool(['first', 'second']);
    worker = await start(harness.evmAdapter(node, pool));

    await worker.stepOnce();

    expect(await harness.payment()).toMatchObject({ status: 'paid' });
  });

  it('reads the final head once per interval', async () => {
    let reads = 0;
    chain.fails = (request) => {
      if (request === 'finalHead') reads += 1;
      return false;
    };
    worker = await start(chain, { finalHeadPollIntervalMs: 15_000 });
    const begin = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(begin);
    await step(worker, 3);
    clock.mockReturnValue(begin + 14_999);
    await worker.stepOnce();
    expect(reads).toBe(1);

    clock.mockReturnValue(begin + 15_000);
    await step(worker, 2);
    expect(reads).toBe(2);
  });

  describe('when the first provider stands still', () => {
    let node: EvmNode;
    let clock: MockInstance<typeof Date.now>;
    let now: number;

    beforeEach(async () => {
      node = new EvmNode(chain);
      worker = await start(harness.evmAdapter(node, node.pool(['stuck', 'healthy'])));
      now = Date.now();
      clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      await worker.stepOnce();
      const past = chain.snapshot();
      chain.addBlock(101, [PAID]);
      addBlocks(102, 103);
      node.answersFrom = ({ provider, subject, method }) => {
        const isHead = method === 'eth_blockNumber' || subject === 'safe';
        return provider === 'stuck' && (isHead || Number(subject) > 100) ? past : undefined;
      };
    });

    afterEach(() => {
      clock.mockRestore();
    });

    it('follows the tip of the next one after a minute, and stays with it', async () => {
      await worker.stepOnce();
      expect(await harness.payment()).toMatchObject({ status: 'waiting' });

      now += 60_000;
      await worker.stepOnce();
      expect(await harness.payment()).toMatchObject({ status: 'seen' });

      chain.addBlock(104);
      await worker.stepOnce();
      expect(worker.metrics).toMatchObject({ blocksIngested: 5, tipLagBlocks: 0 });
      expect(warnings('monitor_tip_stalled')).toEqual([]);
    });

    it('confirms by the final head of the next one after ten minutes', async () => {
      chain.final = 103;
      now += 600_000 - 1;
      await worker.stepOnce();
      expect(await harness.payment()).toMatchObject({ status: 'seen' });
      now += 1;

      await worker.stepOnce();

      expect(await harness.payment()).toMatchObject({ status: 'paid' });
    });
  });

  it('asks the backup for the final head only once it stands still for longer than an epoch', async () => {
    const node = new EvmNode(chain);
    worker = await start(harness.evmAdapter(node, node.pool(['first', 'backup'])));
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const readsOfBackup = (): number =>
      node.requests.filter(({ provider, subject }) => provider === 'backup' && subject === 'safe')
        .length;
    const follow = async (seconds: number): Promise<void> => {
      for (let passed = 0; passed < seconds; passed += 12) {
        now += 12_000;
        chain.addBlock(chain.snapshot().tip + 1);
        await worker.stepOnce();
      }
    };

    for (let epoch = 1; epoch <= 3; epoch += 1) {
      await follow(384);
      chain.final += 32;
    }
    expect(readsOfBackup()).toBe(0);

    await follow(624);
    expect(readsOfBackup()).toBeGreaterThan(0);
  });

  it('warns when the final head stands still, until it moves', async () => {
    worker = await start(chain);
    const begin = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(begin);
    await worker.stepOnce();
    clock.mockReturnValue(begin + 30 * 60_000 - 1);
    chain.addBlock(101);
    await worker.stepOnce();
    expect(warnings('monitor_final_head_stalled')).toEqual([]);

    clock.mockReturnValue(begin + 30 * 60_000);
    await step(worker, 2);
    expect(warnings('monitor_final_head_stalled')).toEqual([
      { network: BASE, block: '100', consecutive_passes: 1 },
    ]);

    chain.final = 101;
    await worker.stepOnce();
    clock.mockReturnValue(begin + 31 * 60_000);
    await worker.stepOnce();
    expect(warnings('monitor_final_head_stalled')).toHaveLength(1);
  });

  it('waits out an outage of block receipts instead of skipping every block', async () => {
    const node = new EvmNode(chain);
    node.misses = ({ method }) => method === 'eth_getBlockReceipts';
    worker = await start(harness.evmAdapter(node), { startBlockNumber: 101n });
    chain.addBlock(101, [PAID]);
    addBlocks(102, 105);
    await step(worker, 4);
    expect(worker.metrics.blocksFailed).toBe(0);

    node.misses = () => false;
    chain.final = 105;
    await worker.stepOnce();
    expect(await harness.payment()).toMatchObject({ status: 'paid' });
  });

  describe('when no block after an unreadable one can be read', () => {
    const held = (block: string, consecutive_passes: number, error = 'null_block_response'): object => ({
      network: BASE,
      block,
      error,
      consecutive_passes,
    });

    beforeEach(async () => {
      worker = await start(chain);
      addBlocks(101, 104);
      chain.unreadable.add(103).add(104);
    });

    it('says which block holds it on the fifth pass and every tenth', async () => {
      await step(worker, 4);
      expect(warnings('monitor_block_unread')).toEqual([]);

      await step(worker, 16);

      expect(warnings('monitor_block_unread')).toEqual([held('103', 5), held('103', 10), held('103', 20)]);
    });

    it('starts over once the block was read', async () => {
      await step(worker, 5);
      chain.unreadable.clear();
      await worker.stepOnce();
      expect(worker.metrics.tipLagBlocks).toBe(0);

      addBlocks(105, 106);
      chain.unreadable.add(105).add(106);
      await step(worker, 4);
      expect(warnings('monitor_block_unread')).toEqual([held('103', 5)]);
      await worker.stepOnce();
      expect(warnings('monitor_block_unread')).toEqual([held('103', 5), held('105', 5)]);
    });

    it('starts over once the block was skipped', async () => {
      await step(worker, 9);
      chain.addBlock(105);
      await worker.stepOnce();
      expect(harness.skippedBlocks()).toEqual(['103-103']);
      expect(warnings('monitor_block_unread')).toEqual([held('103', 5)]);
    });
  });

  it('does not warn about a tip that the node takes a few passes to have', async () => {
    worker = await start(chain);
    for (let tip = 101; tip <= 110; tip += 1) {
      chain.addBlock(tip);
      chain.unreadable.add(tip);
      await step(worker, 6);
      chain.unreadable.clear();
      await worker.stepOnce();
    }
    expect(worker.metrics.tipLagBlocks).toBe(0);
    expect(warnings('monitor_block_unread')).toEqual([]);
  });

  it('says that a block too large for one pass still holds the others', async () => {
    const solana = new SolanaChain(SOLANA);
    const { vm } = harness;
    const deposit = await harness.createSolanaPayment();
    const mention = await vm.run([vm.mention(vm.programId, deposit.address)]);
    solana.servesFullBlocks = false;
    for (const slot of [99, 100]) solana.addBlock(slot);
    solana.addBlock(101, repeatTransaction(mention, 6_000));
    solana.addBlock(102);
    worker = await start(harness.solanaAdapter(solana));

    await step(worker, 5);

    expect(warnings('monitor_block_unread')).toMatchObject([
      { network: SOLANA, block: '101', consecutive_passes: 5 },
    ]);
  });

  it('skips two bad blocks in a row once the tip can be read', async () => {
    addBlocks(101, 105);
    chain.unreadable.add(102).add(103);
    worker = await start(chain);

    await step(worker, 4);

    expect(worker.metrics).toMatchObject({ blocksFailed: 2, tipLagBlocks: 0 });
    expect(worker.metrics.reorgCount).toBe(0);
    expect(warnings('monitor_block_skipped')).toEqual(
      ['102', '103'].map((height) => ({
        network: BASE,
        from_block: height,
        to_block: height,
        last_block_read_in_part: false,
        reason: 'null_block_response',
      })),
    );
  });

  describe('when a payment comes through a contract', () => {
    const FORWARDED: DenseTransaction = { hash: `0x${'c3'.repeat(32)}`, paidInternally: 1_000_000n };
    const byLog = { method: 'log', amount: '2000000', status: 'confirmed' };
    const byTrace = { method: 'trace', amount: '1000000', status: 'confirmed' };
    let node: EvmNode;

    const isTrace = ({ method }: EvmRequest): boolean => method === 'debug_traceBlockByHash';
    const countTraceRequests = (): number => node.requests.filter(isTrace).length;
    const readRows = (): Promise<object[]> =>
      harness.dataSource.query('SELECT method, amount::text, status FROM transfers ORDER BY method');

    beforeEach(async () => {
      const performanceNow = vi.spyOn(performance, 'now');
      node = new EvmNode(chain);
      node.servesTraces = true;
      chain.addBlock(101, [PAID, FORWARDED]);
      addBlocks(102, 104);
      chain.final = 104;
      worker = await start(harness.evmAdapter(node), { startBlockNumber: 101n });
      performanceNow.mockRestore();
    });

    it('is found in the trace of its block', async () => {
      await worker.stepOnce();

      expect(await readRows()).toEqual([byLog, byTrace]);
      expect(warnings('monitor_trace_unread')).toEqual([]);
    });

    it('is found when only the first request for the trace fails', async () => {
      node.fails = (request) => isTrace(request) && countTraceRequests() === 1;

      await worker.stepOnce();

      expect(await readRows()).toEqual([byLog, byTrace]);
      expect(warnings('monitor_trace_unread')).toEqual([]);
    });

    it.each([
      ['fails', 'HTTP 503', () => { node.fails = isTrace; }],
      ['is empty', 'No node has a trace', () => { node.misses = isTrace; }],
      ['leaves transactions out', 'Invalid RPC response', () => { node.shortensTraces = true; }],
    ])('is missed when the trace %s twice, unlike other payments', async (_, reason, disturb) => {
      disturb();

      await worker.stepOnce();

      expect(await readRows()).toEqual([byLog]);
      expect(worker.metrics).toMatchObject({ tipLagBlocks: 0, blocksFailed: 0 });
      const paidIn = chain.snapshot().blocks.get(101)?.hash;
      expect(node.requests.filter((r) => isTrace(r) && r.subject === paidIn)).toHaveLength(2);
      expect(warnings('monitor_trace_unread')[0]).toEqual({
        network: BASE,
        block: '101',
        reason: expect.stringContaining(reason) as string,
      });
    });

    it('waits for the traces of a window only once while none comes', async () => {
      node.hangs = isTrace;

      await worker.stepOnce();

      expect(await readRows()).toEqual([byLog]);
      expect(countTraceRequests()).toBeLessThanOrEqual(2);
      expect(warnings('monitor_trace_unread')).toMatchObject([
        { block: '101', reason: expect.stringContaining('RPC timeout') as string },
        { block: '102', reason: expect.stringContaining('Earlier blocks') as string },
        { block: '103' },
        { block: '104' },
      ]);
    });

    it('is stored by the rescan of an operator', async () => {
      node.fails = isTrace;
      await worker.stepOnce();
      node.fails = () => false;

      expect(await worker.rescanRange(101n, 101n)).toEqual({ scannedBlocks: 1 });

      expect(await readRows()).toEqual([byLog, byTrace]);
    });
  });

  it('works out the state of a payment once per block, however many transfers a block has', async () => {
    const dust = Array.from({ length: 200 }, (_, i) => ({ hash: `0x${String(i)}`, paid: 1n }));
    chain.addBlock(101, dust);
    chain.addBlock(102, [PAID]);
    chain.final = 102;
    worker = await start(chain);
    const query = vi.spyOn(Client.prototype, 'query');

    await worker.stepOnce();

    const locks = query.mock.calls.filter(([sql]) => /"payments".* FOR UPDATE/s.test(sql));
    const [readBlocks, confirmations] = [2, 1];
    expect(locks).toHaveLength(readBlocks + confirmations);
    expect(worker.metrics.transfersConfirmed).toBe(201);
    expect(await harness.payment()).toMatchObject({ status: 'overpaid' });
  });

  it('slows down when the same blocks turn out to be orphaned again and again', async () => {
    chain.addBlock(101, [PAID]);
    addBlocks(102, 104);
    const dead = chain.snapshot();
    worker = await start(chain);
    await worker.stepOnce();
    forkAbove(100, 104);
    chain.final = 104;
    chain.answersFrom = (request) => (request === 'fetchWindow' ? dead : undefined);

    const advanced: number[] = [];
    for (let pass = 0; pass < 5; pass += 1) advanced.push((await worker.stepOnce()).advanced);
    expect(advanced.slice(-3)).toEqual([0, 0, 0]);
    expect(worker.metrics.reorgCount).toBeGreaterThan(1);

    chain.answersFrom = () => undefined;
    await step(worker, 2);
    expect(await harness.payment()).toMatchObject({ status: 'waiting' });
    chain.addBlock(105);
    expect(await worker.stepOnce()).toEqual({ advanced: 1 });
  });

  it('takes ever longer rests while it polls a chain it cannot settle on', async () => {
    chain.addBlock(101, [PAID]);
    addBlocks(102, 104);
    const dead = chain.snapshot();
    worker = await start(chain, { pollIntervalMs: 4_000 });
    await worker.stepOnce();
    forkAbove(100, 104);
    chain.final = 104;
    chain.answersFrom = (request) => (request === 'fetchWindow' ? dead : undefined);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const stepOnce = vi.spyOn(worker, 'stepOnce');

    await worker.start();
    const begin = Date.now();
    const passedAt: number[] = [];
    while (passedAt.length < 5) {
      await vi.advanceTimersToNextTimerAsync();
      passedAt.push(Date.now() - begin);
      await stepOnce.mock.results.at(-1)?.value;
      await setImmediate();
    }

    expect(passedAt).toEqual([50, 550, 1_550, 3_550, 7_550]);
  });

  it('warns when the tip stands still, until it moves', async () => {
    worker = await start(chain);
    const begin = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(begin);
    await worker.stepOnce();
    clock.mockReturnValue(begin + 59_999);
    await worker.stepOnce();
    expect(warnings('monitor_tip_stalled')).toEqual([]);

    clock.mockReturnValue(begin + 60_000);
    await step(worker, 2);
    expect(warnings('monitor_tip_stalled')).toEqual([
      { network: BASE, block: '100', consecutive_passes: 1 },
    ]);

    chain.addBlock(101);
    await worker.stepOnce();
    clock.mockReturnValue(begin + 120_000);
    await worker.stepOnce();
    expect(warnings('monitor_tip_stalled')).toHaveLength(2);
  });

  it('knows a payment whose notification was lost by the time it reads the next block', async () => {
    await harness.reset();
    worker = await start(chain);
    await worker.stepOnce();
    await harness.createBasePayment();
    chain.addBlock(101, [PAID]);
    chain.final = 101;

    await worker.stepOnce();

    expect(await harness.payment()).toMatchObject({ status: 'paid' });
  });

  describe('rescanRange', () => {
    describe('for a block no node lists', () => {
      let solana: SolanaChain;

      beforeEach(async () => {
        solana = new SolanaChain(SOLANA);
        for (const slot of [99, 100, 101, 102]) solana.addBlock(slot);
        solana.finalizedSlot = 102;
        solana.unlisted.add(101);
        worker = await start(harness.solanaAdapter(solana));
        await worker.stepOnce();
      });

      it('reads it when a later one names it as its parent', async () => {
        expect(await worker.rescanRange(101n, 101n)).toEqual({ scannedBlocks: 1 });
      });

      it('fails when no later one is listed either', async () => {
        solana.unlisted.add(102);
        await expect(worker.rescanRange(101n, 101n)).rejects.toThrow('No node of');
      });
    });

    it('refuses heights that are not final, which the follower still has to read', async () => {
      chain.addBlock(101, [PAID]);
      worker = await start(chain, { startBlockNumber: 101n });

      await expect(worker.rescanRange(100n, 101n)).rejects.toThrow('final up to 100');

      expect(await harness.transfers()).toEqual([]);
    });
  });

  describe('on Solana, when getBlocks of the first provider lags behind its getSlot', () => {
    let solana: SolanaChain;

    async function startBehind(providers: string[]): Promise<void> {
      solana = new SolanaChain(SOLANA);
      for (let slot = 99; slot <= 100; slot += 1) solana.addBlock(slot);
      const behind = solana.snapshot();
      for (let slot = 101; slot <= 140; slot += 1) solana.addBlock(slot);
      solana.answersFrom = ({ method, provider }) =>
        method === 'getBlocks' && provider === 'node-1' ? behind : undefined;
      const pool = solana.pool(providers);
      worker = await start(harness.solanaAdapter(solana, pool));
      await step(worker, 2);
    }

    it('asks the next one', async () => {
      await startBehind(['ws://first.invalid', 'ws://second.invalid']);
      expect(worker.metrics.tipLagBlocks).toBe(0);
      expect(warnings('monitor_blocks_missing')).toEqual([]);
    });

    it('warns when there is no other', async () => {
      await startBehind(['ws://first.invalid']);
      expect(worker.metrics.tipLagBlocks).toBe(40);
      expect(warnings('monitor_blocks_missing')).toEqual([
        { network: SOLANA, from_block: '101', tip_block: '140', consecutive_passes: 1 },
      ]);
    });
  });
});
