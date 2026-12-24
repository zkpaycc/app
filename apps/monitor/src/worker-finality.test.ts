import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DenseChain, type DenseTransaction } from '../../../test/dense-chain.js';
import { BASE, MonitorHarness, SOLANA, step } from '../../../test/monitor-harness.js';
import { SolanaChain, repeatTransaction, withSignature } from '../../../test/solana/solana-chain.js';
import type { RpcTransaction, SolanaVm, ZkpayDeposit } from '../../../test/solana/solana-vm.js';
import type { ScannedBlock } from './families/adapter.js';
import type { SolanaMonitorAdapter } from './families/solana.js';
import { proveFinal } from './final-chain.js';
import { acquireOrRenewMonitorLease, confirmFinalBlocks, type MonitorLease } from './store.js';
import type { BlockFollowerWorker } from './worker.js';

describe('BlockFollowerWorker finality', () => {
  let harness: MonitorHarness;
  let worker: BlockFollowerWorker;

  beforeAll(async () => {
    harness = await MonitorHarness.create();
  });

  beforeEach(async () => {
    await harness.reset();
  });

  afterEach(async () => {
    await worker.stop();
  });

  afterAll(async () => {
    await harness.close();
  });

  async function expectNotPaid(): Promise<void> {
    expect(await harness.transfers()).not.toContainEqual(
      expect.objectContaining({ status: 'confirmed' }),
    );
    expect(await harness.payment()).not.toMatchObject({ status: 'paid' });
  }

  async function expectDropped(): Promise<void> {
    expect(await harness.transfers()).toMatchObject([{ status: 'dropped' }]);
    expect(await harness.payment()).toMatchObject({ status: 'waiting' });
    expect(worker.haltReason).toBeNull();
  }

  describe('on a chain without skipped heights', () => {
    const PAID: DenseTransaction = { hash: '0xpaid', paid: 2_000_000n };
    let chain: DenseChain;

    beforeEach(async () => {
      chain = new DenseChain(BASE, await harness.createBasePayment());
      chain.addBlock(100);
      chain.final = 100;
      worker = await harness.startWorker(chain);
    });

    function addBlocks(from: number, to: number): void {
      for (let height = from; height <= to; height += 1) chain.addBlock(height);
    }

    describe('when the block of a payment is replaced and the new chain is final', () => {
      beforeEach(async () => {
        chain.addBlock(101, [PAID]);
        await worker.stepOnce();
        expect(await harness.payment()).toMatchObject({ status: 'seen' });
        chain.rollBackTo(100);
        addBlocks(101, 110);
        chain.final = 108;
      });

      async function expectDroppedAfterRecovery(): Promise<void> {
        chain.fails = () => false;
        chain.unreadable.clear();
        chain.answersFrom = () => undefined;
        await step(worker, 3);
        await expectDropped();
      }

      it('drops the payment', async () => {
        await worker.stepOnce();
        await expectDropped();
      });

      it('does not confirm it while the node has no block at that height', async () => {
        chain.unreadable.add(101);
        await step(worker, 3);
        await expectNotPaid();
        await expectDroppedAfterRecovery();
      });

      it('does not confirm it while the node serves the old block there', async () => {
        const [old, current] = ['0x65f0', chain.snapshot()];
        const stale = {
          ...current,
          blocks: new Map(current.blocks).set(101, {
            hash: old,
            parentHash: '0x64f0',
            transactions: [PAID],
          }),
        };
        chain.answersFrom = (_, height) => (height === 101 ? stale : undefined);
        await step(worker, 3);
        await expectNotPaid();
        await expectDroppedAfterRecovery();
      });

      it('does not confirm it when the blocks above cannot be read', async () => {
        chain.fails = (request) => request === 'fetchWindow';
        await step(worker, 3);
        await expectNotPaid();
        await expectDroppedAfterRecovery();
      });

      it('does not confirm it while no block can be read', async () => {
        chain.fails = (request) => !['tip', 'finalHead'].includes(request);
        await step(worker, 3);
        await expectNotPaid();
        await expectDroppedAfterRecovery();
      });

      it.each([false, true])(
        'drops it when the block above was skipped, with Valkey emptied: %s',
        async (emptied) => {
          chain.unreadable.add(102);
          await step(worker, 2);
          if (emptied) await harness.redis.flushdb();
          await expectNotPaid();

          await expectDroppedAfterRecovery();
        },
      );
    });

    it('finds a payment in the block that replaced one below a skipped block', async () => {
      chain.addBlock(101);
      await worker.stepOnce();
      chain.rollBackTo(100);
      chain.addBlock(101, [PAID]);
      addBlocks(102, 104);
      chain.unreadable.add(102);
      await step(worker, 2);
      expect(harness.skippedBlocks()).toEqual(['102-102']);

      chain.unreadable.clear();
      chain.final = 104;
      await step(worker, 3);

      expect(await harness.payment()).toMatchObject({ status: 'paid' });
    });

    it('waits when a reorg shows up while no header can be read', async () => {
      chain.addBlock(101, [PAID]);
      await worker.stepOnce();
      chain.rollBackTo(100);
      addBlocks(101, 103);
      chain.fails = (request) => ['block', 'finalBlockHash'].includes(request);
      await step(worker, 3);
      expect(worker.metrics.reorgCount).toBe(0);
      expect(worker.haltReason).toBeNull();

      chain.fails = () => false;
      await worker.stepOnce();
      await expectDropped();
    });

    it('confirms only rows whose height and hash both match the final block', async () => {
      const other = '0xother';
      addBlocks(101, 102);
      chain.addBlock(103, [PAID, { ...PAID, hash: '0xb' }, { ...PAID, hash: '0xc' }]);
      await worker.stepOnce();
      const { dataSource, redis } = harness;
      await dataSource.query("UPDATE transfers SET block_hash = $1 WHERE tx_hash = '0xb'", [other]);
      await dataSource.query("UPDATE transfers SET block_number = 102 WHERE tx_hash = '0xc'");
      const block = { height: 103n, hash: chain.snapshot().blocks.get(103)?.hash ?? '' };
      const proof = await proveFinal(() => Promise.resolve(block.hash), [block], []);
      const lease = await acquireOrRenewMonitorLease(redis, BASE, 'recovery-test');

      await confirmFinalBlocks(dataSource, redis, {
        lease: lease as MonitorLease,
        blocks: proof.final,
        final: block,
        position: block,
        tipHeight: 103n,
      });

      expect(
        await dataSource.query("SELECT tx_hash FROM transfers WHERE status = 'confirmed'"),
      ).toEqual([{ tx_hash: PAID.hash }]);
    });

    describe('when a payment waits for proof', () => {
      beforeEach(async () => {
        chain.addBlock(101, [PAID]);
        addBlocks(102, 104);
        chain.final = 103;
        chain.fails = (request) => request === 'finalBlockHash';
        await step(worker, 3);
        expect(await harness.payment()).toMatchObject({ status: 'seen' });
      });

      it('confirms it on the first pass after the node recovers', async () => {
        chain.fails = () => false;
        await worker.stepOnce();
        expect(await harness.payment()).toMatchObject({ status: 'paid' });
      });

      it('confirms it although Valkey was emptied', async () => {
        await harness.redis.flushdb();
        chain.fails = () => false;
        await worker.stepOnce();
        expect(await harness.payment()).toMatchObject({ status: 'paid' });
      });

      it('confirms it when only a higher block cannot be proven', async () => {
        chain.fails = (request, height) => request === 'finalBlockHash' && height > 101;
        await worker.stepOnce();
        expect(await harness.payment()).toMatchObject({ status: 'paid' });
      });
    });

    it('reads one header each time the final head advances, and none in between', async () => {
      const proofs: number[] = [];
      chain.fails = (request, height) => {
        if (request === 'finalBlockHash') proofs.push(height);
        return false;
      };
      for (let height = 101; height <= 110; height += 1) {
        chain.addBlock(height, [{ hash: `0x${String(height)}`, paid: 1n }]);
      }
      chain.final = 105;
      await step(worker, 3);
      expect(proofs).toEqual([105]);

      chain.final = 110;
      await step(worker, 3);
      expect(proofs).toEqual([105, 110]);
      expect(await harness.transfers()).toHaveLength(10);
      expect(worker.metrics.transfersConfirmed).toBe(10);
    });

    it('reads none when the adapter only delivers final blocks', async () => {
      const requests: string[] = [];
      chain.fails = (request) => {
        requests.push(request);
        return false;
      };
      Object.assign(chain, { finalBlockHash: null });
      chain.addBlock(101, [PAID]);
      chain.final = 101;

      await worker.stepOnce();

      expect(await harness.payment()).toMatchObject({ status: 'paid' });
      expect(requests).not.toContain('block');
      expect(requests).not.toContain('finalBlockHash');
    });

    it('reads one more header for each block below a gap', async () => {
      const proofs: number[] = [];
      chain.fails = (request, height) => {
        if (request === 'finalBlockHash') proofs.push(height);
        return false;
      };
      addBlocks(101, 106);
      chain.unreadable.add(103);
      await step(worker, 3);
      expect(harness.skippedBlocks()).toEqual(['103-103']);
      proofs.length = 0;

      chain.final = 106;
      await step(worker, 3);
      expect(proofs).toEqual([106, 102]);

      chain.addBlock(107);
      chain.final = 107;
      await worker.stepOnce();
      expect(proofs).toEqual([106, 102, 107]);
    });

    it('links a payment to a final block far above it', async () => {
      chain.addBlock(101, [PAID]);
      addBlocks(102, 240);
      await step(worker, 3);
      const proofs: number[] = [];
      chain.fails = (request, height) => {
        if (request === 'finalBlockHash') proofs.push(height);
        return false;
      };

      chain.final = 240;
      await worker.stepOnce();

      expect(await harness.payment()).toMatchObject({ status: 'paid' });
      expect(proofs).toEqual([240]);
    });

    it('confirms what is below a fork as soon as it is found', async () => {
      chain.addBlock(101, [PAID]);
      chain.addBlock(102);
      await worker.stepOnce();
      chain.rollBackTo(101);
      addBlocks(102, 103);
      chain.final = 101;
      chain.fails = (request) => ['block', 'finalBlockHash'].includes(request);
      await worker.stepOnce();
      await expectNotPaid();

      chain.fails = (request, height) => request === 'fetchWindow' && height === 102;
      await worker.stepOnce();

      expect(await harness.payment()).toMatchObject({ status: 'paid' });
    });

    it('does not rewind for a stray block although Valkey was emptied', async () => {
      addBlocks(101, 103);
      await worker.stepOnce();
      await harness.redis.flushdb();
      const stray = { hash: '0xstray', parentHash: '0xdead', transactions: [] };
      const straying = { ...chain.snapshot(), blocks: new Map([[104, stray]]) };
      chain.answersFrom = (_, height) => (height === 104 ? straying : undefined);
      chain.addBlock(104);

      await step(worker, 2);

      expect(worker.metrics.reorgCount).toBe(0);
    });

    it('does not halt when a node on a dead fork answers for the next block', async () => {
      chain.addBlock(101);
      const dead = chain.snapshot();
      chain.rollBackTo(100);
      addBlocks(101, 103);
      chain.final = 103;
      await worker.stepOnce();
      const stray = { hash: '0xstray', parentHash: '0xdead', transactions: [] };
      chain.answersFrom = (_, height) =>
        height === 104 ? { ...dead, blocks: new Map([[104, stray]]) } : undefined;
      chain.addBlock(104, [PAID]);
      chain.final = 104;

      await step(worker, 2);
      expect(worker.haltReason).toBeNull();

      chain.answersFrom = () => undefined;
      await worker.stepOnce();
      expect(worker.metrics).toMatchObject({ tipLagBlocks: 0, reorgCount: 0 });
      expect(await harness.payment()).toMatchObject({ status: 'paid' });
    });

    it('settles on a new chain that is shorter than what a dead fork made it read', async () => {
      addBlocks(101, 105);
      await worker.stepOnce();
      const stray = { hash: '0xstray', parentHash: '0xdead', transactions: [] };
      const straying = { ...chain.snapshot(), tip: 106, blocks: new Map([[106, stray]]) };
      chain.answersFrom = (request, height) =>
        request === 'tip' || (request === 'fetchWindow' && height === 106) ? straying : undefined;
      await worker.stepOnce();
      expect(worker.metrics.reorgCount).toBe(0);

      chain.answersFrom = () => undefined;
      chain.rollBackTo(101);
      chain.addBlock(102, [PAID]);
      addBlocks(103, 104);
      chain.final = 104;
      await step(worker, 2);

      expect(await harness.payment()).toMatchObject({ status: 'paid' });
    });

    it('settles on a shorter chain once that grows, although Valkey was emptied', async () => {
      addBlocks(101, 105);
      await worker.stepOnce();
      await harness.redis.flushdb();
      chain.rollBackTo(101);
      chain.addBlock(102, [PAID]);
      addBlocks(103, 104);
      chain.final = 104;
      await step(worker, 2);

      addBlocks(105, 106);
      await step(worker, 2);

      expect(await harness.payment()).toMatchObject({ status: 'paid' });
    });

    it('keeps a payment when the tip lags after Valkey was emptied', async () => {
      addBlocks(101, 104);
      chain.addBlock(105, [PAID]);
      await worker.stepOnce();
      await harness.redis.flushdb();
      chain.final = 103;
      const behind = { ...chain.snapshot(), tip: 104 };
      chain.answersFrom = (request) => (request === 'tip' ? behind : undefined);

      await worker.stepOnce();

      expect(await harness.payment()).toMatchObject({ status: 'seen' });
      expect(worker.metrics.reorgCount).toBe(0);
    });

    it('leaves an orphaned block behind that a node on the dead fork keeps serving', async () => {
      chain.addBlock(101);
      await worker.stepOnce();
      const dead = chain.snapshot();
      chain.rollBackTo(100);
      chain.addBlock(101);
      chain.addBlock(102, [PAID]);
      addBlocks(103, 108);
      chain.final = 106;
      chain.answersFrom = (request, height) =>
        request === 'block' && height === 101 ? dead : undefined;

      await step(worker, 3);

      expect(worker.haltReason).toBeNull();
      expect(worker.metrics.tipLagBlocks).toBe(0);
      expect(await harness.payment()).toMatchObject({ status: 'paid' });
    });

    describe('when the node shows another block at a height that was final', () => {
      beforeEach(async () => {
        addBlocks(101, 104);
        chain.final = 104;
        await worker.stepOnce();
        chain.rollBackTo(103);
        chain.addBlock(104, [PAID]);
        chain.addBlock(105);
        chain.final = 105;
      });

      it('halts and changes nothing any more', async () => {
        await step(worker, 3);

        expect(worker.haltReason).toContain('Reorg crossed final_block_number (104)');
        expect(await harness.transfers()).toEqual([]);
      });

      it('halts again after a restart', async () => {
        await worker.stop();
        worker = await harness.startWorker(chain);

        await worker.stepOnce();

        expect(worker.haltReason).toContain('Reorg crossed final_block_number (104)');
      });
    });

    it('reports how far its final block is behind while nothing can be proven', async () => {
      addBlocks(101, 104);
      chain.final = 104;
      chain.fails = (request) => request === 'finalBlockHash';
      await worker.stepOnce();
      expect(worker.metrics.finalLagBlocks).toBe(5);

      chain.fails = () => false;
      await worker.stepOnce();
      expect(worker.metrics.finalLagBlocks).toBe(0);
    });

    it('follows a reorg although Valkey was emptied', async () => {
      addBlocks(101, 103);
      await worker.stepOnce();
      await harness.redis.flushdb();
      chain.rollBackTo(101);
      chain.addBlock(102, [PAID]);
      addBlocks(103, 105);

      await step(worker, 2);

      expect(worker.haltReason).toBeNull();
      expect(await harness.transfers()).toMatchObject([{ block: '102' }]);
    });

    describe('when a transaction does something else on another fork', () => {
      const read = (): Promise<object[]> =>
        harness.dataSource.query('SELECT direction, amount::int, status FROM transfers ORDER BY id');

      async function replaceWith(transaction: DenseTransaction): Promise<void> {
        chain.rollBackTo(100);
        chain.addBlock(101, [transaction]);
        addBlocks(102, 103);
        chain.final = 103;
        await step(worker, 2);
      }

      it('takes the new amounts of a dropped payment and sweep', async () => {
        chain.addBlock(101, [{ hash: '0xa', paid: 2_000_000n, swept: 1_500_000n }]);
        await worker.stepOnce();

        await replaceWith({ hash: '0xa', paid: 1_000_000n, swept: 700_000n });

        expect(await read()).toEqual([
          { direction: 'in', amount: 1_000_000, status: 'confirmed' },
          { direction: 'sweep', amount: 700_000, status: 'confirmed' },
        ]);
        expect(await harness.payment()).not.toMatchObject({ status: 'paid' });
      });

      it('takes the new asset, sender, role and match', async () => {
        chain.addBlock(101, [PAID]);
        await worker.stepOnce();
        const unknownAsset = `${BASE}/erc20:0x${'ab'.repeat(20)}`;
        const wholeWindow = chain.fetchWindow.bind(chain);
        chain.fetchWindow = async (from, to) =>
          (await wholeWindow(from, to)).map(
            (frame) =>
              frame && {
                ...frame,
                candidates: frame.candidates.map((candidate) => ({
                  ...candidate,
                  asset: unknownAsset,
                  from: `${BASE}:0xother`,
                })),
              },
          );

        await replaceWith(PAID);

        const rows = await harness.dataSource.query<object[]>(
          'SELECT asset, from_address, role, match, digest, status FROM transfers',
        );
        expect(rows).toEqual([
          {
            asset: unknownAsset,
            from_address: `${BASE}:0xother`,
            role: 'payment',
            match: 'unknown_asset',
            digest: null,
            status: 'confirmed',
          },
        ]);
        expect(await harness.payment()).toMatchObject({ status: 'waiting' });
      });

      it('moves a pending payment to the deposit its final block names', async () => {
        const other = await harness.createBasePayment(0x55);
        const received = (): Promise<object[]> =>
          harness.dataSource.query(
            `SELECT status, received_pending::int AS pending, received_confirmed::int AS confirmed
             FROM payments ORDER BY deposit_address`,
          );
        chain.addBlock(101, [PAID]);
        await worker.stepOnce();
        expect(await received()).toEqual([
          { status: 'seen', pending: 2_000_000, confirmed: 0 },
          { status: 'waiting', pending: 0, confirmed: 0 },
        ]);

        chain.rollBackTo(100);
        chain.addBlock(101, [{ ...PAID, watched: other }]);
        chain.final = 101;
        await worker.rescanRange(101n, 101n);

        expect(await received()).toEqual([
          { status: 'waiting', pending: 0, confirmed: 0 },
          { status: 'paid', pending: 0, confirmed: 2_000_000 },
        ]);
      });

      it('never changes a confirmed row', async () => {
        chain.addBlock(101, [PAID]);
        chain.final = 101;
        await worker.stepOnce();
        chain.addBlock(102, [{ ...PAID, paid: 1n }]);
        await worker.stepOnce();
        expect(await read()).toMatchObject([{ amount: 2_000_000, status: 'confirmed' }]);
      });
    });

    describe('rescanRange', () => {
      it('refuses a block from another fork, and one no node can prove', async () => {
        chain.addBlock(101, [PAID]);
        const dead = chain.snapshot();
        chain.rollBackTo(100);
        addBlocks(101, 104);
        chain.final = 104;
        await worker.stepOnce();
        chain.answersFrom = (request) => (request === 'fetchWindow' ? dead : undefined);

        await expect(worker.rescanRange(101n, 101n)).rejects.toThrow('not proven');

        chain.answersFrom = () => undefined;
        chain.fails = (request) => request === 'finalBlockHash';
        await expect(worker.rescanRange(101n, 101n)).rejects.toThrow('final chain: HTTP 503');

        expect(await harness.transfers()).toEqual([]);
      });
    });
  });

  describe('on Solana', () => {
    let vm: SolanaVm;
    let deposit: ZkpayDeposit;
    let paid: RpcTransaction;
    let chain: SolanaChain;
    let adapter: SolanaMonitorAdapter;

    beforeEach(async () => {
      ({ vm } = harness);
      deposit = await harness.createSolanaPayment();
      paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
      chain = new SolanaChain(SOLANA);
      chain.addBlock(99);
      chain.addBlock(100);
      chain.addBlock(101, [paid]);
      adapter = harness.solanaAdapter(chain);
      worker = await harness.startWorker(adapter);
      await worker.stepOnce();
      expect(await harness.payment()).toMatchObject({ status: 'seen' });
    });

    async function mention(): Promise<RpcTransaction[]> {
      return repeatTransaction(await vm.run([vm.mention(vm.programId, deposit.address)]), 1);
    }

    function replaceFrom101(slots: readonly number[]): void {
      chain.rollBackTo(100);
      for (const slot of slots) chain.addBlock(slot);
    }

    it('keeps a payment when the tip lags and the final slot was skipped', async () => {
      for (const slot of [102, 104, 105, 106]) chain.addBlock(slot);
      chain.addBlock(107, [withSignature(paid, 'later')]);
      chain.finalizedSlot = 102;
      await step(worker, 2);
      const behind = { ...chain.snapshot(), tipSlot: 106 };
      chain.answersFrom = ({ method, params }) =>
        method === 'getSlot' && (params[0] as { commitment: string }).commitment !== 'finalized'
          ? behind
          : undefined;
      chain.finalizedSlot = 103;

      await worker.stepOnce();

      expect(await harness.transfers()).toMatchObject([
        { status: 'confirmed', block: '101' },
        { status: 'detected', block: '107' },
      ]);
      expect(worker.metrics.reorgCount).toBe(0);
    });

    it('drops a replaced payment when getBlocks fails after the new chain is final', async () => {
      replaceFrom101([101, 102, 103, 140]);
      chain.finalizedSlot = 110;
      chain.fails = ({ method }) => method === 'getBlocks';

      await worker.stepOnce();
      await expectNotPaid();

      chain.fails = () => false;
      await step(worker, 2);
      await expectDropped();
    });

    it('goes on reading new blocks while the node refuses every proof', async () => {
      await worker.stop();
      const adapter = harness.solanaAdapter(chain, chain.pool({ breakerOpenDurationMs: 30_000 }));
      worker = await harness.startWorker(adapter);
      chain.fails = ({ params }) =>
        (params.at(-1) as { commitment: string }).commitment === 'finalized' && params.length === 2;
      for (let slot = 102; slot <= 130; slot += 1) {
        chain.addBlock(slot, [withSignature(paid, `paid-${String(slot)}`)]);
        chain.finalizedSlot = slot;
        await worker.stepOnce();
      }

      expect(worker.metrics.tipLagBlocks).toBe(0);
      expect(await harness.transfers()).toHaveLength(30);
      await expectNotPaid();
    });

    it('drops a payment whose slot the final chain skipped, unnoticed behind a bad block', async () => {
      replaceFrom101([102, 103, 104]);
      chain.fails = ({ method, params }) => method === 'getBlock' && params[0] === 102;
      await step(worker, 2);
      expect(harness.skippedBlocks()).toEqual(['102-102']);

      chain.finalizedSlot = 104;
      await step(worker, 3);
      await expectNotPaid();

      chain.fails = () => false;
      await step(worker, 3);
      await expectDropped();
    });

    it('drops it when the bad block was read in part and does not name our block', async () => {
      chain.rollBackTo(100);
      chain.addBlock(101);
      chain.addBlock(102);
      chain.addBlock(103, await mention());
      for (const slot of [104, 105, 106]) chain.addBlock(slot);
      chain.unlisted.add(102);
      chain.fails = ({ method, params }) =>
        method === 'getTransaction' || (method === 'getBlock' && params[0] === 102);
      await step(worker, 4);

      chain.finalizedSlot = 106;
      await step(worker, 2);
      await expectNotPaid();

      chain.fails = () => false;
      chain.unlisted.clear();
      await step(worker, 4);
      await expectDropped();
    });

    it('drops a replaced payment when a stream frame of the old fork moves the final head past it', async () => {
      chain.addBlock(102);
      const [oldFrame] = await adapter.fetchWindow(102n, 102n, await harness.loadWatchSet(adapter));
      replaceFrom101([101, 102, 103]);
      chain.finalizedSlot = 103;

      await worker.ingestStreamedFrame(oldFrame as ScannedBlock);

      await expectDropped();
    });
  });
});
