import type { StructuredLogger } from '@app/domain';
import type { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MonitorHarness, SOLANA, step } from '../../../test/monitor-harness.js';
import { SolanaChain, blockSeconds, repeatTransaction } from '../../../test/solana/solana-chain.js';
import type { RpcTransaction, SolanaVm, ZkpayDeposit } from '../../../test/solana/solana-vm.js';
import type { BlockHeader, BlockRef, FamilyAdapter, ScannedBlock } from './families/adapter.js';
import type { SolanaMonitorAdapter } from './families/solana.js';
import type { BlockFollowerWorker } from './worker.js';

const OPTIMISM = 'eip155:10';

/** An empty chain without skipped heights, one block fetch at a time. */
class HeaderChain implements FamilyAdapter {
  readonly family = 'eip155';
  readonly network = OPTIMISM;
  readonly mode = 'block_follower' as const;
  readonly unreadable = new Set<bigint>();
  readonly scanned: bigint[] = [];
  wrongParentAt: bigint | null = null;

  constructor(
    public tipHeight: bigint,
    public finalHeight: bigint,
  ) {}

  tip(): Promise<BlockRef> {
    return Promise.resolve({ number: this.tipHeight, hash: this.hash(this.tipHeight) });
  }

  finalHead(): Promise<BlockRef> {
    return Promise.resolve({ number: this.finalHeight, hash: this.hash(this.finalHeight) });
  }

  finalBlockHash = (height: bigint): Promise<string> =>
    this.unreadable.has(height)
      ? Promise.reject(new Error('Block not found'))
      : Promise.resolve(this.hash(height));

  block(ref: bigint | BlockRef): Promise<BlockHeader | null> {
    const number = typeof ref === 'bigint' ? ref : ref.number;
    if (this.unreadable.has(number)) return Promise.resolve(null);
    return Promise.resolve({
      number,
      hash: this.hash(number),
      parentHash: number === this.wrongParentAt ? '0xunknown' : this.hash(number - 1n),
      time: new Date(0),
    });
  }

  scan(header: BlockHeader): Promise<[]> {
    this.scanned.push(header.number);
    return Promise.resolve([]);
  }

  protected hash(number: bigint): string {
    return `0x${number.toString(16).padStart(64, '0')}`;
  }
}

describe('BlockFollowerWorker recovery', () => {
  let harness: MonitorHarness;
  let dataSource: DataSource;
  let vm: SolanaVm;

  beforeAll(async () => {
    harness = await MonitorHarness.create();
    ({ dataSource, vm } = harness);
  });

  beforeEach(async () => {
    await harness.reset();
  });

  afterAll(async () => {
    await harness.close();
  });

  function newSolanaChain(): SolanaChain {
    const chain = new SolanaChain(SOLANA);
    chain.addBlock(99);
    return chain;
  }

  describe('a Solana block that stays unreadable while later ones are fine', () => {
    let chain: SolanaChain;

    beforeEach(async () => {
      const deposit = await harness.createSolanaPayment();
      vm.fundWallet(deposit.destination);
      chain = newSolanaChain();
      chain.addBlock(100);
      chain.addBlock(103, [
        await vm.run([vm.transferSol(deposit.address, 2_000_000n), vm.sweepNative(deposit)]),
      ]);
      chain.addBlock(104);
      chain.fails = ({ method }) => method === 'getTransaction';
    });

    it('waits, then skips the block and names the heights it left out', async () => {
      const worker = await harness.startWorker(harness.solanaAdapter(chain));

      await worker.stepOnce();
      expect(worker.metrics.blocksIngested).toBe(1);
      expect(worker.metrics.blocksFailed).toBe(0);

      await worker.stepOnce();
      expect(worker.metrics.blocksFailed).toBe(1);
      expect(worker.metrics.blocksIngested).toBe(2);
      expect(harness.skippedBlocks()).toEqual(['101-103']);
      await worker.stop();
    });

    it('reads the block when an operator asks for it, and only once', async () => {
      const worker = await harness.startWorker(harness.solanaAdapter(chain));
      await step(worker, 3);
      expect(await harness.transfers()).toEqual([]);
      chain.fails = () => false;
      chain.finalizedSlot = 104;

      await worker.rescanRange(101n, 103n);
      const recovered = [
        { direction: 'in', amount: '2000000', status: 'confirmed', block: '103' },
        { direction: 'sweep', amount: '1990000', status: 'confirmed', block: '103' },
      ];
      expect(await harness.transfers()).toEqual(recovered);
      expect(await harness.payment()).toEqual({ status: 'paid', settlement: 'forwarded' });

      const [events] = await dataSource.query<object[]>('SELECT count(*) AS count FROM events');
      await worker.rescanRange(100n, 104n);
      expect(await harness.transfers()).toEqual(recovered);
      expect(await dataSource.query('SELECT count(*) AS count FROM events')).toEqual([events]);
      await worker.stop();
    });
  });

  describe('a Solana block with a payment and transactions that mention the deposit', () => {
    let chain: SolanaChain;
    let deposit: ZkpayDeposit;

    async function mentions(count: number, name?: string): Promise<RpcTransaction[]> {
      const mention = await vm.run([vm.mention(vm.programId, deposit.address)]);
      return repeatTransaction(mention, count, name);
    }

    beforeEach(async () => {
      deposit = await harness.createSolanaPayment();
      chain = newSolanaChain();
      chain.servesFullBlocks = false;
      chain.addBlock(100);
    });

    it('is read although some requests fail on every pass', async () => {
      const paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
      chain.addBlock(101, [paid, ...(await mentions(300))]);
      let calls = 0;
      chain.fails = ({ method }) => method === 'getTransaction' && ++calls % 100 === 0;
      const worker = await harness.startWorker(harness.solanaAdapter(chain), { maxBlockRetries: 5 });

      await step(worker, 2);

      expect(await harness.transfers()).toMatchObject([{ amount: '2000000', block: '101' }]);
      expect(calls).toBe(303);
      await worker.stop();
    });

    it('has its payment stored when it is skipped, and nothing twice after the rescan', async () => {
      const paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
      chain.addBlock(101, [paid, ...(await mentions(1))]);
      chain.addBlock(102);
      chain.fails = ({ method }) => method === 'getTransaction';
      const worker = await harness.startWorker(harness.solanaAdapter(chain));

      await step(worker, 2);
      expect(worker.metrics).toMatchObject({ blocksIngested: 2, blocksFailed: 1 });
      expect(harness.warnings('monitor_block_skipped')).toMatchObject([
        { from_block: '101', to_block: '101', last_block_read_in_part: true },
      ]);
      expect(await harness.transfers()).toMatchObject([{ status: 'confirming', block: '101' }]);

      chain.finalizedSlot = 102;
      await worker.stepOnce();
      const confirmed = [{ direction: 'in', amount: '2000000', status: 'confirmed', block: '101' }];
      expect(await harness.transfers()).toEqual(confirmed);
      expect(await harness.payment()).toMatchObject({ status: 'paid' });

      chain.fails = () => false;
      await worker.rescanRange(101n, 101n);
      expect(await harness.transfers()).toEqual(confirmed);
      await worker.stop();
    });

    describe('that is new', () => {
      let now: number;
      let worker: BlockFollowerWorker;

      function passSeconds(seconds: number): void {
        now += seconds * 1_000;
      }

      beforeEach(async () => {
        now = blockSeconds(102) * 1_000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
        chain.addBlock(101, [paid, ...(await mentions(1))]);
        chain.addBlock(102);
        chain.fails = ({ method }) => method === 'getTransaction';
        worker = await harness.startWorker(harness.solanaAdapter(chain));
      });

      afterEach(async () => {
        vi.restoreAllMocks();
        await worker.stop();
      });

      it('is read in full when the node has its transactions a few seconds later', async () => {
        await step(worker, 5);
        expect(await harness.transfers()).toEqual([]);

        passSeconds(5);
        chain.fails = () => false;
        await worker.stepOnce();

        expect(harness.warnings('monitor_block_skipped')).toEqual([]);
        expect(await harness.transfers()).toMatchObject([{ amount: '2000000', block: '101' }]);
      });

      it('is stored in part once it is 15 seconds old', async () => {
        await step(worker, 2);
        passSeconds(14);
        await worker.stepOnce();

        expect(harness.warnings('monitor_block_skipped')).toMatchObject([
          { to_block: '101', last_block_read_in_part: true },
        ]);
      });

      it('is stored in part 15 seconds after the first try when the node gives no block time', async () => {
        chain.hasBlockTimes = false;
        await step(worker, 2);
        passSeconds(14);
        await worker.stepOnce();
        expect(harness.warnings('monitor_block_skipped')).toEqual([]);

        passSeconds(1);
        await worker.stepOnce();
        expect(harness.warnings('monitor_block_skipped')).toHaveLength(1);
      });
    });

    it('has nothing of a payment stored whose sweep is unread, and all of it after the rescan', async () => {
      await vm.run([vm.transferSol(deposit.address, 1_000_000n)]);
      vm.fundWallet(deposit.destination);
      const sweptAndPaid = await vm.run([
        vm.sweepNative(deposit),
        vm.transferSol(deposit.address, 2_000_000n),
      ]);
      chain.addBlock(101, [sweptAndPaid]);
      chain.addBlock(102);
      chain.finalizedSlot = 102;
      chain.fails = ({ method }) => method === 'getTransaction';
      const worker = await harness.startWorker(harness.solanaAdapter(chain));

      await step(worker, 3);
      expect(await harness.transfers()).toEqual([]);

      chain.fails = () => false;
      await worker.rescanRange(101n, 101n);
      expect(await harness.transfers()).toEqual([
        { direction: 'in', amount: '2000000', status: 'confirmed', block: '101' },
        { direction: 'sweep', amount: '995000', status: 'confirmed', block: '101' },
      ]);
      await worker.stop();
    });

    it.each([
      [6, 20],
      [7, 20],
      [12, 20],
      [7, 1],
    ])('does not stop the monitor when %i follow each other, reading %i at once', async (count, windowSize) => {
      const paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
      for (const [i, mention] of (await mentions(count)).entries()) {
        chain.addBlock(101 + i, i === 0 ? [paid, mention] : [mention]);
      }
      chain.addBlock(101 + count);
      chain.fails = ({ method }) => method === 'getTransaction';
      const worker = await harness.startWorker(harness.solanaAdapter(chain), { windowSize });

      await step(worker, count + 2);

      expect(await harness.transfers()).toMatchObject([{ amount: '2000000', block: '101' }]);
      expect(worker.metrics).toMatchObject({ tipLagBlocks: 0, blocksFailed: count });
      await worker.stop();
    });

    it('does not keep other blocks from being read while its transactions fail', async () => {
      const paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
      chain.addBlock(101, [paid, ...(await mentions(30))]);
      for (let slot = 102; slot <= 110; slot += 1) chain.addBlock(slot);
      chain.fails = ({ method }) => method === 'getTransaction';
      const pool = chain.pool({ breakerOpenDurationMs: 30_000 });
      const worker = await harness.startWorker(harness.solanaAdapter(chain, pool));

      await step(worker, 2);

      expect(await harness.transfers()).toMatchObject([{ amount: '2000000', block: '101' }]);
      expect(worker.metrics.tipLagBlocks).toBe(0);
      await worker.stop();
    });

    it.each([
      ['with one such block in five', 5],
      ['with nothing but such blocks', 1],
    ])('is stored in part after two attempts %s', async (_, every) => {
      const paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
      chain.fails = ({ method }) => method === 'getTransaction';
      const worker = await harness.startWorker(harness.solanaAdapter(chain), { maxBlockRetries: 5 });
      let mostBehind = 0;
      for (let slot = 101; slot <= 130; slot += 1) {
        const own = slot % every === 0 ? await mentions(1, `in-${String(slot)}`) : [];
        chain.addBlock(slot, slot === 116 ? [paid, ...own] : own);
        await step(worker, 2);
        mostBehind = Math.max(mostBehind, worker.metrics.tipLagBlocks);
      }

      expect(mostBehind).toBeLessThanOrEqual(1);
      expect(await harness.transfers()).toMatchObject([{ amount: '2000000', block: '116' }]);
      await worker.stop();
    });

    it('is read to its end before it can be skipped, however many passes that takes', async () => {
      chain.addBlock(101, await mentions(1_700));
      chain.addBlock(102);
      const worker = await harness.startWorker(harness.solanaAdapter(chain));

      await step(worker, 4);

      expect(worker.metrics).toMatchObject({ blocksIngested: 3, blocksFailed: 0 });
      await worker.stop();
    });

    it('is read at once when the node catches up after many empty answers', async () => {
      const before = chain.snapshot();
      chain.addBlock(101, await mentions(30));
      chain.answersFrom = ({ method }) => (method === 'getTransaction' ? before : undefined);
      const pool = chain.pool({ breakerOpenDurationMs: 30_000 });
      const worker = await harness.startWorker(harness.solanaAdapter(chain, pool));
      await worker.stepOnce();
      expect(worker.metrics.blocksIngested).toBe(1);

      chain.answersFrom = () => undefined;
      await worker.stepOnce();

      expect(worker.metrics).toMatchObject({ blocksIngested: 2, blocksFailed: 0 });
      await worker.stop();
    });

    it('is rescanned to its end, however many attempts that takes', async () => {
      const paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
      chain.addBlock(101, [...(await mentions(1_200)), paid]);
      chain.addBlock(102);
      chain.finalizedSlot = 102;
      const worker = await harness.startWorker(harness.solanaAdapter(chain), {
        startBlockNumber: 102n,
      });

      expect(await worker.rescanRange(101n, 102n)).toEqual({ scannedBlocks: 2 });

      expect(await harness.transfers()).toMatchObject([{ status: 'confirmed', block: '101' }]);
      await worker.stop();
    });

    it('loses its payment again when the block is replaced right after it was skipped', async () => {
      const paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
      chain.addBlock(101, [paid, ...(await mentions(1))]);
      chain.addBlock(102);
      chain.fails = ({ method, params }) => {
        const isFirstReadAfterSkip = method === 'getBlocks' && params[0] === 102;
        if (isFirstReadAfterSkip) {
          chain.rollBackTo(100);
          for (const slot of [101, 102]) chain.addBlock(slot);
        }
        return method === 'getTransaction';
      };
      const worker = await harness.startWorker(harness.solanaAdapter(chain));

      await step(worker, 2);

      expect(worker.metrics.reorgCount).toBe(1);
      expect(await harness.transfers()).toMatchObject([{ status: 'dropped' }]);
      await worker.stop();
    });

    it('is skipped together with a block before it that no node lists', async () => {
      chain.addBlock(101);
      chain.addBlock(102, await mentions(1));
      chain.addBlock(103);
      chain.unlisted.add(101);
      chain.fails = ({ method }) => method === 'getTransaction';
      const worker = await harness.startWorker(harness.solanaAdapter(chain));

      await step(worker, 2);

      expect(worker.metrics).toMatchObject({ blocksFailed: 1, tipLagBlocks: 0 });
      expect(harness.skippedBlocks()).toEqual(['101-102']);
      await worker.stop();
    });

    it('is recognised as part of a reorg before it is skipped', async () => {
      chain.addBlock(101);
      const worker = await harness.startWorker(harness.solanaAdapter(chain));
      await worker.stepOnce();

      chain.rollBackTo(100);
      const paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
      chain.addBlock(101, [paid]);
      chain.addBlock(102, await mentions(1));
      chain.addBlock(103);
      chain.fails = ({ method }) => method === 'getTransaction';
      await step(worker, 2);

      expect(worker.metrics).toMatchObject({ reorgCount: 1, blocksFailed: 1 });
      expect(await harness.transfers()).toMatchObject([{ amount: '2000000', block: '101' }]);
      await worker.stop();
    });
  });

  it('keeps retrying when no later block can be read either', async () => {
    const chain = newSolanaChain();
    for (const slot of [100, 101, 102]) chain.addBlock(slot);
    chain.fails = ({ method, params }) => method === 'getBlock' && Number(params[0]) > 100;
    const worker = await harness.startWorker(harness.solanaAdapter(chain));

    await step(worker, 5);
    expect(worker.metrics).toMatchObject({ blocksIngested: 1, blocksFailed: 0 });

    chain.fails = () => false;
    await worker.stepOnce();
    expect(worker.metrics).toMatchObject({ blocksIngested: 3, tipLagBlocks: 0 });
    await worker.stop();
  });

  it('finds a payment in a block a lagging node left out, across a skipped slot', async () => {
    const deposit = await harness.createSolanaPayment();
    const chain = newSolanaChain();
    chain.addBlock(100);
    chain.addBlock(101, [await vm.run([vm.transferSol(deposit.address, 2_000_000n)])]);
    chain.unlisted.add(101);
    const worker = await harness.startWorker(harness.solanaAdapter(chain));

    await worker.stepOnce();
    expect(worker.metrics).toMatchObject({ blocksIngested: 1, tipLagBlocks: 1 });

    chain.addBlock(103);
    await worker.stepOnce();
    expect(worker.isHalted).toBe(false);
    expect(worker.metrics).toMatchObject({ blocksIngested: 3, tipLagBlocks: 0 });
    expect(await harness.transfers()).toMatchObject([{ amount: '2000000', block: '101' }]);
    await worker.stop();
  });

  it('follows a reorg across a skipped slot', async () => {
    const deposit = await harness.createSolanaPayment();
    const paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
    const chain = newSolanaChain();
    chain.addBlock(100);
    chain.addBlock(102, [paid]);
    const worker = await harness.startWorker(harness.solanaAdapter(chain));
    await worker.stepOnce();

    chain.rollBackTo(100);
    chain.addBlock(101, [paid]);
    chain.addBlock(104);
    await worker.stepOnce();

    expect(worker.metrics).toMatchObject({ reorgCount: 1, tipLagBlocks: 0 });
    expect(await harness.transfers()).toMatchObject([{ amount: '2000000', block: '101' }]);
    await worker.stop();
  });

  it('does not rewind for a replaced block that it had read after its last checkpoint', async () => {
    const chain = newSolanaChain();
    chain.addBlock(100);
    chain.finalizedSlot = 100;
    const options = { checkpointIntervalBlocks: 25 };
    const first = await harness.startWorker(harness.solanaAdapter(chain), options);
    await first.stepOnce();
    chain.addBlock(101);
    await first.stepOnce();
    await first.stop();

    chain.rollBackTo(100);
    for (const slot of [102, 103]) chain.addBlock(slot);
    chain.finalizedSlot = 103;
    const second = await harness.startWorker(harness.solanaAdapter(chain), options);
    await step(second, 2);

    expect(second.metrics).toMatchObject({ reorgCount: 0, finalLagBlocks: 0 });
    await second.stop();
  });

  it('skips a bad block although the next one is beyond its window', async () => {
    const chain = newSolanaChain();
    for (const slot of [100, 101, 130, 131]) chain.addBlock(slot);
    chain.fails = ({ method, params }) => method === 'getBlock' && params[0] === 101;
    const worker = await harness.startWorker(harness.solanaAdapter(chain));

    await step(worker, 2);

    expect(worker.metrics).toMatchObject({ blocksFailed: 1, blocksIngested: 3, tipLagBlocks: 0 });
    expect(harness.skippedBlocks()).toEqual(['101-101']);
    await worker.stop();
  });

  it('crosses a run of skipped slots longer than its window', async () => {
    const chain = newSolanaChain();
    chain.addBlock(100);
    for (let slot = 110; slot <= 130; slot += 1) chain.addBlock(slot);
    const worker = await harness.startWorker(harness.solanaAdapter(chain), { windowSize: 5 });

    await worker.stepOnce();

    expect(worker.metrics).toMatchObject({ blocksIngested: 22, tipLagBlocks: 0 });
    const [last] = chain.requests.filter(({ method }) => method === 'getBlocks').slice(-1);
    expect(Number(last?.params[1]) - Number(last?.params[0])).toBeLessThan(5);
    await worker.stop();
  });

  it('skips bad blocks with skipped slots between them, reading one at once', async () => {
    const chain = newSolanaChain();
    for (const slot of [100, 101, 104, 105]) chain.addBlock(slot);
    chain.fails = ({ method, params }) =>
      method === 'getBlock' && [101, 104].includes(Number(params[0]));
    const worker = await harness.startWorker(harness.solanaAdapter(chain), { windowSize: 1 });

    await step(worker, 5);

    expect(worker.metrics).toMatchObject({ blocksFailed: 2, tipLagBlocks: 0 });
    await worker.stop();
  });

  it('never skips the newest block', async () => {
    const chain = new HeaderChain(101n, 100n);
    chain.unreadable.add(101n);
    const worker = await harness.startWorker(chain);

    await step(worker, 4);

    expect(worker.metrics).toMatchObject({ blocksIngested: 1, blocksFailed: 0 });
    await worker.stop();
  });

  it('names every block it skipped', async () => {
    const chain = new HeaderChain(105n, 100n);
    chain.unreadable.add(102n).add(104n);
    const worker = await harness.startWorker(chain);

    await step(worker, 3);

    expect(harness.skippedBlocks()).toEqual(['102-102', '104-104']);
    await worker.stop();
  });

  describe('rescanRange on a chain without skipped heights', () => {
    it('reads blocks again', async () => {
      const chain = new HeaderChain(103n, 103n);
      const worker = await harness.startWorker(chain);
      await worker.stepOnce();
      chain.scanned.length = 0;

      expect(await worker.rescanRange(101n, 102n)).toEqual({ scannedBlocks: 2 });

      expect(chain.scanned).toEqual([101n, 102n]);
      await worker.stop();
    });

    it('fails on a block it cannot read', async () => {
      const chain = new HeaderChain(103n, 103n);
      const worker = await harness.startWorker(chain);
      chain.unreadable.add(102n);

      await expect(worker.rescanRange(100n, 103n)).rejects.toMatchObject({ blockNumber: 102n });

      await worker.stop();
    });
  });

  describe('on a live stream', () => {
    let chain: SolanaChain;
    let adapter: SolanaMonitorAdapter;

    beforeEach(async () => {
      const deposit = await harness.createSolanaPayment();
      chain = newSolanaChain();
      chain.addBlock(100);
      chain.addBlock(101);
      chain.addBlock(102, [await vm.run([vm.transferSol(deposit.address, 2_000_000n)])]);
      chain.addBlock(103);
      chain.addBlock(104);
      adapter = harness.solanaAdapter(chain);
    });

    async function streamedFrame(slot: bigint): Promise<ScannedBlock> {
      const [frame] = await adapter.fetchWindow(slot, slot, await harness.loadWatchSet(adapter));
      if (frame === undefined) throw new Error('No block was read');
      return frame;
    }

    const cursor = async (): Promise<object | undefined> => {
      const [row] = await dataSource.query<object[]>(
        'SELECT tip_block::text AS block, tip_hash AS hash FROM monitor_cursors',
      );
      return row;
    };

    const setCursor = (block: number, hash: string): Promise<unknown> =>
      dataSource.query(
        `INSERT INTO monitor_cursors (network, tip_block, tip_hash, final_block)
         VALUES ($1, $2, $3, 100)`,
        [SOLANA, block, hash],
      );

    it('does not jump over blocks a lagging node leaves out after a skipped block', async () => {
      await setCursor(101, '');
      const frame = await streamedFrame(104n);
      const worker = await harness.startWorker(adapter);
      chain.unlisted.add(102).add(103);

      await worker.ingestStreamedFrame(frame);
      expect(await cursor()).toEqual({ block: '101', hash: '' });

      chain.unlisted.clear();
      await worker.ingestStreamedFrame(frame);
      expect(await cursor()).toEqual({ block: '104', hash: 'hash-104' });
      expect(await harness.transfers()).toMatchObject([{ amount: '2000000', block: '102' }]);
      await worker.stop();
    });

    it('does not fill a gap from the middle when a node leaves out its start', async () => {
      await setCursor(101, '');
      const frame = await streamedFrame(104n);
      const worker = await harness.startWorker(adapter, { windowSize: 1 });
      chain.unlisted.add(102);

      await worker.ingestStreamedFrame(frame);

      expect(await cursor()).toEqual({ block: '101', hash: '' });
      await worker.stop();
    });

    it('refuses a block that names another parent', async () => {
      await setCursor(103, 'hash-103');
      const { header, ...content } = await streamedFrame(104n);
      const worker = await harness.startWorker(adapter);

      await worker.ingestStreamedFrame({ ...content, header: { ...header, parentHash: 'other' } });

      expect(await cursor()).toEqual({ block: '103', hash: 'hash-103' });
      await worker.stop();
    });
  });

  describe('when a block does not follow the last one', () => {
    const error = vi.fn();
    const warn = vi.fn();
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn,
      error,
      child: () => logger,
    } as unknown as StructuredLogger;

    beforeEach(() => {
      error.mockClear();
      warn.mockClear();
    });

    it('retries while the walk back cannot be read', async () => {
      const chain = new HeaderChain(101n, 99n);
      const worker = await harness.startWorker(chain, { logger });
      await worker.stepOnce();

      const forked = new ForkedChain(chain, 100n);
      forked.tipHeight = 102n;
      forked.unreadable.add(101n);
      const other = await harness.startWorker(forked, { logger });
      await worker.stop();
      await other.stepOnce();
      expect(other.isHalted).toBe(false);

      forked.unreadable.clear();
      await step(other, 2);
      expect(other.isHalted).toBe(false);
      expect(other.metrics.reorgCount).toBe(1);
      expect(error).not.toHaveBeenCalled();
      await other.stop();
    });

    it('does not rewind when the named parent is not the block the node serves', async () => {
      const chain = new HeaderChain(101n, 99n);
      const worker = await harness.startWorker(chain, { logger });
      await worker.stepOnce();
      chain.wrongParentAt = 102n;
      chain.tipHeight = 102n;

      await worker.stepOnce();
      expect(worker.isHalted).toBe(false);
      expect(worker.metrics).toMatchObject({ reorgCount: 0, blocksIngested: 2 });

      chain.wrongParentAt = null;
      await worker.stepOnce();
      expect(worker.metrics).toMatchObject({ reorgCount: 0, blocksIngested: 3 });
      await worker.stop();
    });

    it('says so, but not on every pass, while the parent stays unknown', async () => {
      const chain = new HeaderChain(200n, 99n);
      chain.wrongParentAt = 102n;
      const worker = await harness.startWorker(chain, { logger });

      await step(worker, 10);

      const mismatch = {
        network: OPTIMISM,
        block: '102',
        parent_hash: '0xunknown',
        last_hash: `0x${(101).toString(16).padStart(64, '0')}`,
      };
      expect(warn.mock.calls).toEqual([
        ['monitor_parent_mismatch', { ...mismatch, consecutive_passes: 1 }],
        ['monitor_parent_mismatch', { ...mismatch, consecutive_passes: 10 }],
      ]);
      await worker.stop();
    });

    it('logs why it halts when the fork is below finality', async () => {
      const chain = new HeaderChain(101n, 101n);
      const worker = await harness.startWorker(chain, { logger });
      await worker.stepOnce();
      await worker.stop();

      const forked = new ForkedChain(chain, 99n);
      forked.tipHeight = 102n;
      const other = await harness.startWorker(forked, { logger });
      await other.stepOnce();

      expect(other.isHalted).toBe(true);
      expect(error).toHaveBeenCalledWith('monitor_halted', {
        network: OPTIMISM,
        reason: other.haltReason,
      });
      await other.stop();
    });
  });
});

/** The same chain up to `forkHeight`, with other blocks above it. */
class ForkedChain extends HeaderChain {
  constructor(
    original: HeaderChain,
    private readonly forkHeight: bigint,
  ) {
    super(original.tipHeight, original.finalHeight);
  }

  protected override hash(number: bigint): string {
    return number > this.forkHeight ? `${super.hash(number)}f` : super.hash(number);
  }
}
