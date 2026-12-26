import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { RegistryProvider } from '@app/chain';
import { createAppDataSource } from '@app/db';
import { createLogger } from '@app/domain';
import { CORE_TERM_TAGS, FAMILY_CODES, decodeId, digest, encodeId } from '@zkpay/core';
import { schemeConstants } from '@zkpay/sdk/evm';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { eventually } from '../../../test/eventually.js';
import { BlockStore } from './block-store.js';
import type { BlockStreamer } from './families/adapter.js';
import { ScriptedChain, type ScriptedTransfer } from '../../../test/scripted-chain.js';
import { DATABASE_URL, REDIS_URL } from '../../../test/stores.js';
import { ChainMonitor } from './chain-monitor.js';

const BASE = 'eip155:8453';
const ETHEREUM = 'eip155:1';
const BASE_SEPOLIA = 'eip155:84532';
const USDC = `${BASE}/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`;
const UNLISTED = `${BASE}/erc20:0x${'fa'.repeat(20)}`;
const DEPOSIT = `0x${'11'.repeat(20)}`;
const OTHER_DEPOSIT = `0x${'22'.repeat(20)}`;
const PRICE = 2_000_000n;

interface StoredPayment {
  readonly status: string;
  readonly settlement: string;
  readonly received: string;
  readonly pending: string;
  readonly version: number;
}

describe('ChainMonitor', () => {
  const registry = new RegistryProvider().client;
  let dataSource: DataSource;
  let redis: Redis;
  let chain: ScriptedChain;
  let monitor: ChainMonitor;
  let logs: { readonly message: string; readonly block?: string }[];

  beforeAll(async () => {
    dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations();
    redis = new Redis(REDIS_URL);
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE events, transfers, payments CASCADE');
    await redis.flushdb();
    await addPayment(DEPOSIT);
    logs = [];
    chain = new ScriptedChain(BASE);
    chain.addBlock(100n);
    monitor = newMonitor();
    await monitor.runOnce();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await monitor.stop();
  });

  afterAll(async () => {
    await dataSource.query('TRUNCATE events, transfers, payments CASCADE');
    await redis.quit();
    await dataSource.destroy();
  });

  function newMonitor(
    options: { readonly pollIntervalMs?: number; readonly retryDelayMs?: number } = {},
  ): ChainMonitor {
    const sink = (line: string): void => {
      logs.push(JSON.parse(line) as (typeof logs)[number]);
    };
    return new ChainMonitor({
      adapter: chain,
      dataSource,
      redis,
      registry,
      pollIntervalMs: 20,
      retryDelayMs: 20,
      ...options,
      logger: createLogger('test', { sink }),
    });
  }

  async function addPayment(address: string, network = BASE): Promise<void> {
    const addressBytes = Buffer.from(address.slice(2), 'hex');
    const { payload } = decodeId(
      encodeId({
        family: FAMILY_CODES.eip155,
        scheme: 1,
        networkRef: Buffer.from(network === BASE ? '2105' : '01', 'hex'),
        anchor: schemeConstants().factoryBytes,
        destination: addressBytes,
        nonce: new Uint8Array(16),
        terms: [{ tag: CORE_TERM_TAGS.amount, value: Buffer.from(PRICE.toString(16), 'hex') }],
      }),
    );
    await dataSource.query(
      `INSERT INTO payments (digest, id_bytes, family, scheme, network_ref, network, anchor,
         destination, destination_caip10, nonce, terms, asset, amount, deposit_bytes,
         deposit_address, watch_address, ref, kind, livemode, registered_via)
       VALUES ($1, $2, 'eip155', 1, '\\x01', $3, '\\x01', '\\x01', 'to',
         decode(repeat('00', 16), 'hex'), '\\x', $4, $5, $6, $7, $7, 'ref', 'single', true,
         'anonymous')`,
      [
        Buffer.from(digest(payload)),
        Buffer.from(payload),
        network,
        USDC,
        PRICE.toString(10),
        addressBytes,
        address,
      ],
    );
  }

  const pay = (txHash = '0xa', change: Partial<ScriptedTransfer> = {}): ScriptedTransfer => ({
    txHash,
    to: DEPOSIT,
    asset: USDC,
    amount: PRICE,
    ...change,
  });

  async function paymentOf(address = DEPOSIT): Promise<StoredPayment | undefined> {
    const [payment] = await dataSource.query<StoredPayment[]>(
      `SELECT status, settlement_status AS settlement, received_confirmed AS received,
              received_pending AS pending, state_version AS version
       FROM payments WHERE watch_address = $1`,
      [address],
    );
    return payment;
  }

  const statusOf = async (address?: string): Promise<string | undefined> =>
    (await paymentOf(address))?.status;

  const listTransfers = (): Promise<object[]> =>
    dataSource.query(
      `SELECT tx_hash, block_number::int AS block, status, match FROM transfers ORDER BY tx_hash`,
    );

  /** Runs rounds until `check` passes, as blocks are read again with a delay. */
  const roundsUntil = (check: () => Promise<void> | void): Promise<void> =>
    eventually(async () => {
      await monitor.runOnce().catch(() => undefined);
      await check();
    });

  const expectStatus = async (status: string): Promise<void> => {
    expect(await statusOf()).toBe(status);
  };

  const rewindTo = (height: number): Promise<unknown> =>
    redis.set(`zkpay:monitor:cursor:${BASE}`, height);

  const expectCursor = async (height: number): Promise<void> => {
    expect(await redis.get(`zkpay:monitor:cursor:${BASE}`)).toBe(String(height));
  };

  const messages = (): string[] => logs.map(({ message }) => message);

  describe('a payment', () => {
    it('is seen at the tip and paid once its block is final', async () => {
      chain.addBlock(101n, [pay()]);
      await monitor.runOnce();
      expect(await statusOf()).toBe('seen');

      chain.final = 101n;
      await monitor.runOnce();

      expect(await statusOf()).toBe('paid');
      expect(await listTransfers()).toEqual([
        { tx_hash: '0xa', block: 101, status: 'confirmed', match: 'expected' },
      ]);
    });

    it('is found on another network of the family, without paying anything', async () => {
      await addPayment(OTHER_DEPOSIT, ETHEREUM);
      chain.addBlock(101n, [pay('0xa', { to: OTHER_DEPOSIT })]);
      chain.final = 101n;
      await monitor.runOnce();

      expect(await listTransfers()).toMatchObject([{ match: 'wrong_network' }]);
      expect(await statusOf(OTHER_DEPOSIT)).not.toBe('paid');
    });

    it('has nothing to do with money of a testnet', async () => {
      await addPayment(OTHER_DEPOSIT, BASE_SEPOLIA);
      chain.addBlock(101n, [pay('0xa', { to: OTHER_DEPOSIT })]);
      await monitor.runOnce();

      expect(await listTransfers()).toEqual([]);
    });

    it('does not change when its block is read again', async () => {
      chain.addBlock(101n, [pay()]);
      await monitor.runOnce();
      const before = await paymentOf();
      await rewindTo(100);
      await monitor.stop();
      monitor = newMonitor();

      await monitor.runOnce();

      expect(chain.reads.filter((height) => height === 101n)).toHaveLength(2);
      expect(await listTransfers()).toHaveLength(1);
      expect(await paymentOf()).toEqual(before);
    });
  });

  it('stores a block with thousands of transfers', async () => {
    const payouts = Array.from({ length: 5_000 }, (_, index) =>
      pay(`0x${index.toString(16)}`, { amount: 1n }),
    );
    chain.addBlock(101n, payouts);
    chain.final = 101n;

    await monitor.runOnce();

    expect(await paymentOf()).toMatchObject({ received: '5000', pending: '0' });
  });

  describe('a token that the registry does not know', () => {
    const fakes = (count: number, to: string): ScriptedTransfer[] =>
      Array.from({ length: count }, (_, index) =>
        pay(`${to.slice(0, 4)}-${String(index)}`, { to, asset: UNLISTED }),
      );

    const countUnknown = async (): Promise<object[]> =>
      dataSource.query(
        `SELECT '0x' || encode(deposit_bytes, 'hex') AS deposit, count(*)::int FROM transfers
         WHERE match = 'unknown_asset' GROUP BY deposit_bytes ORDER BY deposit_bytes`,
      );

    it('pays nothing, and is stored a hundred times for one deposit', async () => {
      await addPayment(OTHER_DEPOSIT);
      chain.addBlock(101n, [...fakes(60, DEPOSIT), ...fakes(3, OTHER_DEPOSIT)]);
      await monitor.runOnce();
      const more = fakes(120, DEPOSIT).slice(60);
      chain.addBlock(102n, [...more, pay('0xa', { to: OTHER_DEPOSIT })]);
      chain.final = 102n;
      await monitor.runOnce();

      expect(await countUnknown()).toEqual([
        { deposit: DEPOSIT, count: 100 },
        { deposit: OTHER_DEPOSIT, count: 3 },
      ]);
      expect(await statusOf()).toBe('waiting');
      expect(await statusOf(OTHER_DEPOSIT)).toBe('paid');
    });

    it('takes no room from real payments', async () => {
      const payments = Array.from({ length: 150 }, (_, index) =>
        pay(`0x${index.toString(16)}`, { amount: 1n }),
      );
      chain.addBlock(101n, [...fakes(1, DEPOSIT), ...payments]);
      chain.final = 101n;

      await monitor.runOnce();

      expect(await paymentOf()).toMatchObject({ received: '150' });
    });

    it('is not forwarded when somebody sweeps it', async () => {
      chain.addBlock(101n, [pay(), pay('0xb', { asset: UNLISTED, isSweep: true })]);
      chain.final = 101n;
      await monitor.runOnce();

      expect(await listTransfers()).toMatchObject([{ tx_hash: '0xa' }]);
      expect(await paymentOf()).toMatchObject({ status: 'paid', settlement: 'none' });
    });
  });

  it('stores blocks that pay the same payment at the same time', async () => {
    for (let height = 101n; height <= 140n; height += 1n) {
      chain.addBlock(height, [pay(`0x${height.toString(16)}`)]);
    }
    await monitor.runOnce();

    expect(await listTransfers()).toHaveLength(40);
    expect(chain.reads).toHaveLength(41);
  });

  describe('a confirmed payment', () => {
    it('stays confirmed when its block is read again', async () => {
      chain.addBlock(101n, [pay()]);
      chain.final = 101n;
      await monitor.runOnce();
      await monitor.stop();
      await rewindTo(100);
      chain.unprovable.add(101n);
      monitor = newMonitor();

      await monitor.runOnce();

      expect(await listTransfers()).toMatchObject([{ status: 'confirmed' }]);
      expect(await statusOf()).toBe('paid');
    });
  });

  it('tells that money arrived before it tells that the same block forwarded it', async () => {
    chain.addBlock(101n, [pay('0xb'), pay('0xa', { isSweep: true })]);
    chain.final = 101n;

    await monitor.runOnce();

    expect(await dataSource.query('SELECT type FROM events ORDER BY seq')).toEqual([
      { type: 'payment.seen' },
      { type: 'payment.confirmed' },
      { type: 'payment.forwarded' },
    ]);
  });

  describe('a sweep', () => {
    beforeEach(async () => {
      chain.addBlock(101n, [pay()]);
      chain.addBlock(102n, [pay('0xb', { isSweep: true })]);
      chain.final = 101n;
      await monitor.runOnce();
    });

    it('settles the payment once it is final', async () => {
      expect(await paymentOf()).toMatchObject({ settlement: 'pending' });

      chain.final = 102n;
      await monitor.runOnce();

      expect(await paymentOf()).toMatchObject({ settlement: 'forwarded' });
    });

    it('does not count when the final chain left it out', async () => {
      chain.rollBackTo(101n);
      chain.addBlock(102n);
      chain.final = 102n;

      await monitor.runOnce();

      expect(await paymentOf()).toMatchObject({ settlement: 'none' });
    });
  });

  describe('when a reorg replaces blocks', () => {
    beforeEach(async () => {
      chain.addBlock(101n, [pay()]);
      await monitor.runOnce();
      chain.rollBackTo(100n);
    });

    it('takes back a payment that is gone', async () => {
      chain.addBlocks(101n, 102n);
      chain.final = 102n;

      await monitor.runOnce();

      expect(await listTransfers()).toMatchObject([{ status: 'dropped' }]);
      expect(await statusOf()).toBe('waiting');
    });

    it('follows a payment to its new block, with the amount it has there', async () => {
      chain.addBlock(101n);
      chain.addBlock(102n, [pay('0xa', { amount: 1n })]);
      chain.final = 102n;

      await monitor.runOnce();

      expect(await listTransfers()).toMatchObject([{ block: 102, status: 'confirmed' }]);
      expect(await statusOf()).not.toBe('paid');
    });

    it('takes money back from a payment whose transaction now pays another', async () => {
      await addPayment(OTHER_DEPOSIT);
      chain.addBlock(101n, [pay('0xa', { to: OTHER_DEPOSIT })]);
      chain.addBlock(102n);
      chain.final = 102n;

      await monitor.runOnce();

      expect(await statusOf()).toBe('waiting');
      expect(await statusOf(OTHER_DEPOSIT)).toBe('paid');
    });

    it('finds a payment far below the tip', async () => {
      chain.addBlocks(101n, 600n);
      await monitor.runOnce();
      chain.rollBackTo(110n);
      chain.addBlock(111n, [pay('0xb')]);
      chain.addBlocks(112n, 601n);

      await roundsUntil(async () => {
        expect(await listTransfers()).toMatchObject([
          { tx_hash: '0xa' },
          { tx_hash: '0xb', block: 111 },
        ]);
      });
    });

    it('finds a payment that is new in a replaced block', async () => {
      chain.addBlock(101n, [pay('0xb')]);
      chain.addBlock(102n);
      chain.final = 102n;

      await monitor.runOnce();

      expect(await listTransfers()).toMatchObject([
        { tx_hash: '0xa', status: 'dropped' },
        { tx_hash: '0xb', status: 'confirmed' },
      ]);
      expect(logs).toMatchObject([{ message: 'monitor_reorg', block: '101' }]);
      expect(await statusOf()).toBe('paid');
    });
  });

  describe('when a reorg is hard to see', () => {
    beforeEach(async () => {
      chain.addBlock(101n, [pay()]);
      await monitor.runOnce();
    });

    const expectPaid = async (): Promise<void> => {
      chain.final = chain.tipHeight;
      await roundsUntil(() => expectStatus('paid'));
    };

    it('finds the payment after the first new block could not be read', async () => {
      chain.rollBackTo(100n);
      chain.addBlock(101n, [pay()]);
      chain.addBlock(102n);
      chain.unreadable.add(102n);
      await monitor.runOnce();
      chain.unreadable.clear();
      chain.addBlock(103n);
      await monitor.runOnce();
      await expectPaid();
    });

    it('asks for the new block by its hash, so that no lagging node gives the old one', async () => {
      chain.lagOnce(101n);
      chain.rollBackTo(100n);
      chain.addBlock(101n, [pay('0xb')]);
      chain.addBlock(102n);

      await monitor.runOnce();

      expect(chain.reads).toEqual([100n, 101n, 102n, 101n]);
      expect(await listTransfers()).toMatchObject([{ tx_hash: '0xa' }, { tx_hash: '0xb' }]);
    });

    it('finds a new payment when the next block came while the old one was being stored', async () => {
      const lock = dataSource.createQueryRunner();
      await lock.startTransaction();
      await lock.query('SELECT FROM payments FOR UPDATE');
      chain.addBlock(102n, [pay('0xb')]);
      const storesOldBlock = monitor.runOnce();
      await eventually(async () => {
        const waiting = await dataSource.query<object[]>(
          `SELECT FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        expect(waiting).toHaveLength(1);
      });
      chain.rollBackTo(101n);
      chain.addBlock(102n, [pay('0xc')]);
      chain.addBlock(103n);
      const readsNextBlock = monitor.runOnce();
      await eventually(() => {
        expect(chain.reads).toContain(103n);
      });
      await sleep(50);
      await lock.commitTransaction();
      await lock.release();
      await Promise.all([storesOldBlock, readsNextBlock]);

      await roundsUntil(async () => {
        expect((await listTransfers()).at(-1)).toMatchObject({ tx_hash: '0xc' });
      });
    });

    it('never stores a block that was replaced while a node sent it', async () => {
      const read = chain.readBlock.bind(chain);
      const isSent = Promise.withResolvers<undefined>();
      vi.spyOn(chain, 'readBlock').mockImplementationOnce(async (...request) => {
        const oldBlock = await read(...request);
        await isSent.promise;
        return oldBlock;
      });
      chain.addBlock(102n, [pay('0xb')]);
      const readsOldBlock = monitor.runOnce();
      await eventually(() => {
        expect(chain.reads).toContain(102n);
      });
      chain.rollBackTo(101n);
      chain.addBlock(102n, [pay('0xc')]);
      chain.addBlock(103n, [pay('0xd')]);
      const readsNextBlock = monitor.runOnce();
      await eventually(async () => {
        expect(await listTransfers()).toHaveLength(2);
      });

      isSent.resolve(undefined);
      await Promise.all([readsOldBlock, readsNextBlock]);

      await roundsUntil(async () => {
        expect(await listTransfers()).toMatchObject([
          { tx_hash: '0xa' },
          { tx_hash: '0xc' },
          { tx_hash: '0xd' },
        ]);
      });
    });

    describe('and its transaction is two blocks higher now', () => {
      const expectInNewBlock = async (): Promise<void> => {
        await eventually(async () => {
          expect(await listTransfers()).toMatchObject([{ block: 104 }]);
        });
      };

      const replaceBlocks = (payment: ScriptedTransfer): void => {
        chain.rollBackTo(101n);
        chain.addBlocks(102n, 103n);
        chain.addBlock(104n, [payment]);
        chain.unreadable.add(103n);
      };

      beforeEach(async () => {
        await dataSource.query('TRUNCATE events, transfers CASCADE');
      });

      it('keeps the payment when a node sends the old block after the new one', async () => {
        const read = chain.readBlock.bind(chain);
        const isSent = Promise.withResolvers<undefined>();
        vi.spyOn(chain, 'readBlock').mockImplementationOnce(async (...request) => {
          const oldBlock = await read(...request);
          await isSent.promise;
          return oldBlock;
        });
        chain.addBlock(102n, [pay()]);
        const readsOldBlock = monitor.runOnce();
        await eventually(() => {
          expect(chain.reads).toContain(102n);
        });
        replaceBlocks(pay());
        const readsNewBlock = monitor.runOnce();
        await expectInNewBlock();

        isSent.resolve(undefined);
        await Promise.all([readsOldBlock, readsNewBlock]);

        await expectInNewBlock();
      });

      it('keeps the payment when the old block is traced after the new one', async () => {
        await monitor.stop();
        chain.tracer = chain;
        monitor = newMonitor();
        chain.addBlock(102n, [pay('0xa', { isTraced: true })]);
        const trace = chain.traceBlock.bind(chain);
        const isTraced = Promise.withResolvers<undefined>();
        const traces = vi.spyOn(chain, 'traceBlock').mockImplementation(async (block, payments) => {
          const traced = await trace(block, payments);
          if (block.number === 102n) await isTraced.promise;
          return traced;
        });
        const readsOldBlock = monitor.runOnce();
        await eventually(() => {
          expect(traces).toHaveBeenCalled();
        });
        replaceBlocks(pay('0xa', { isTraced: true }));
        const readsNewBlock = monitor.runOnce();
        await expectInNewBlock();

        isTraced.resolve(undefined);
        await Promise.all([readsOldBlock, readsNewBlock]);

        await expectInNewBlock();
      });
    });

    it('finds a new payment in a block that was replaced while the monitor was down', async () => {
      chain.addBlock(102n);
      await monitor.runOnce();
      await monitor.stop();
      chain.rollBackTo(101n);
      chain.addBlock(102n, [pay('0xb')]);
      chain.addBlock(103n);
      monitor = newMonitor();

      await monitor.runOnce();

      expect(await listTransfers()).toMatchObject([{ tx_hash: '0xa' }, { tx_hash: '0xb' }]);
    });

    it('still checks the last blocks when the first poll after a restart fails', async () => {
      chain.addBlock(102n);
      await monitor.runOnce();
      await monitor.stop();
      chain.rollBackTo(101n);
      chain.addBlock(102n, [pay('0xb')]);
      const all = (from: bigint, to: bigint): Promise<bigint[]> =>
        Promise.resolve([101n, 102n].filter((height) => height >= from && height <= to));
      chain.listHeights = vi.fn(all).mockRejectedValueOnce(new Error('node is down'));
      monitor = newMonitor();

      await expect(monitor.runOnce()).rejects.toThrow('node is down');
      await monitor.runOnce();

      expect(await listTransfers()).toMatchObject([{ tx_hash: '0xa' }, { tx_hash: '0xb' }]);
    });

    it('finds a payment that moved while the monitor was down', async () => {
      await monitor.stop();
      chain.rollBackTo(100n);
      chain.addBlock(101n);
      chain.addBlock(102n, [pay()]);
      await rewindTo(102);
      chain.addBlock(103n);
      chain.final = 101n;
      monitor = newMonitor();
      await expectPaid();
    });
  });

  it('drops a payment when the final chain has no block at its height', async () => {
    chain.addBlock(101n, [pay()]);
    await monitor.runOnce();
    chain.rollBackTo(100n);
    chain.addBlock(102n);
    chain.final = 102n;

    await monitor.runOnce();

    expect(await listTransfers()).toMatchObject([{ status: 'dropped' }]);
    expect(await statusOf()).toBe('waiting');
  });

  it('asks for a newer block than the last one after a minute without any', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    chain.addBlock(101n);
    await monitor.runOnce();
    const tip = vi.spyOn(chain, 'tip');
    await monitor.runOnce();
    vi.advanceTimersByTime(61_000);
    await monitor.runOnce();
    vi.useRealTimers();

    expect(tip.mock.calls).toEqual([[101n], [102n]]);
  });

  describe('its progress', () => {
    const pass = (minutes: number): void => {
      vi.advanceTimersByTime(minutes * 60_000);
    };

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['performance'] });
      chain.addBlock(101n, [pay()]);
      await monitor.runOnce();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('ends when no block comes for five minutes, and starts again with the next one', async () => {
      pass(4);
      await monitor.runOnce();
      expect(monitor.isMakingProgress()).toBe(true);
      pass(2);
      await monitor.runOnce();
      expect(monitor.isMakingProgress()).toBe(false);

      chain.addBlock(102n);
      await monitor.runOnce();
      expect(monitor.isMakingProgress()).toBe(true);
    });

    it('ends when no node tells which blocks are final, though new ones come', async () => {
      vi.spyOn(chain, 'readFinalChain').mockRejectedValue(new Error('No node can tell'));
      pass(6);
      chain.addBlock(102n);
      await expect(monitor.runOnce()).rejects.toThrow('No node can tell');
      expect(monitor.isMakingProgress()).toBe(false);

      vi.restoreAllMocks();
      await monitor.runOnce();
      expect(monitor.isMakingProgress()).toBe(true);
    });

    it('ends when every block that should be final cannot be proven', async () => {
      chain.final = 101n;
      chain.unprovable.add(101n);
      pass(6);
      chain.addBlock(102n);
      await monitor.runOnce();
      expect(monitor.isMakingProgress()).toBe(false);

      chain.unprovable.clear();
      await monitor.runOnce();
      expect(monitor.isMakingProgress()).toBe(true);
    });

    it('goes on while no payment waits for a proof', async () => {
      chain.final = 101n;
      await monitor.runOnce();
      pass(6);
      chain.addBlock(102n);
      await monitor.runOnce();

      expect(monitor.isMakingProgress()).toBe(true);
    });

    it('goes on while one block cannot be proven and another one can', async () => {
      chain.unprovable.add(101n);
      pass(6);
      chain.addBlock(102n, [pay('0xb')]);
      chain.final = 102n;
      await monitor.runOnce();

      expect(monitor.isMakingProgress()).toBe(true);
    });
  });

  describe('the transfers of other networks', () => {
    beforeEach(async () => {
      chain.addBlock(101n, [pay('0xa'), pay('0xb')]);
      await monitor.runOnce();
      chain.final = 101n;
    });

    it('stay as they are', async () => {
      await dataSource.query(`UPDATE transfers SET network = $1 WHERE tx_hash = '0xb'`, [ETHEREUM]);

      await monitor.runOnce();

      expect(await listTransfers()).toMatchObject([
        { tx_hash: '0xa', status: 'confirmed' },
        { tx_hash: '0xb', status: 'detected' },
      ]);
    });

    it('are no reason to ask which blocks are final', async () => {
      await dataSource.query('UPDATE transfers SET network = $1', [ETHEREUM]);
      const readFinalChain = vi.spyOn(chain, 'readFinalChain');

      await monitor.runOnce();

      expect(readFinalChain).not.toHaveBeenCalled();
    });
  });

  describe('when no node can prove a block final', () => {
    it('leaves the payment unconfirmed and confirms the others', async () => {
      const other = `0x${'22'.repeat(20)}`;
      await addPayment(other);
      chain.addBlock(101n, [pay()]);
      chain.addBlock(102n, [pay('0xb', { to: other })]);
      chain.final = 102n;
      chain.unprovable.add(101n);

      await monitor.runOnce();
      expect([await statusOf(), await statusOf(other)]).toEqual(['seen', 'paid']);
      expect(logs).toMatchObject([
        {
          message: 'monitor_blocks_unproven',
          blocks: 1,
          newest: '101',
          error: { message: 'No node can tell' },
        },
      ]);

      chain.unprovable.clear();
      await monitor.runOnce();
      expect(await statusOf()).toBe('paid');
    });

    it('names the newest one, whichever fails first', async () => {
      chain.addBlock(101n, [pay()]);
      chain.addBlock(102n, [pay('0xb')]);
      const hashAt = async (height: bigint): Promise<string> => {
        if (height === 102n) await sleep(20);
        throw new Error(`No node can tell for ${height.toString(10)}`);
      };
      vi.spyOn(chain, 'readFinalChain').mockResolvedValue({ height: 102n, hashAt });

      await monitor.runOnce();

      expect(logs).toMatchObject([
        { blocks: 2, newest: '102', error: { message: 'No node can tell for 102' } },
      ]);
    });
  });

  describe('with payments in more blocks than it looks up at once', () => {
    const heights = Array.from({ length: 120 }, (_, index) => 900n + BigInt(index));

    beforeEach(async () => {
      await rewindTo(899);
      for (const height of heights) {
        chain.addBlock(height, [pay(`0x${height.toString(16)}`, { amount: 1n })]);
      }
      await monitor.runOnce();
      chain.final = chain.tipHeight;
    });

    it('confirms all that became final at once', async () => {
      await monitor.runOnce();

      expect(await paymentOf()).toMatchObject({ received: '120', pending: '0' });
    });

    it('asks about a hundred of them while no node can tell', async () => {
      for (const height of heights) chain.unprovable.add(height);

      await monitor.runOnce();

      expect(logs).toMatchObject([{ message: 'monitor_blocks_unproven', blocks: 100 }]);
    });
  });

  it('closes the connections to its nodes when it stops', async () => {
    await monitor.stop();

    expect(chain.isClosed).toBe(true);
  });

  describe('when a block cannot be processed', () => {
    it('goes on with the next ones and finds the payment when it can be read again', async () => {
      chain.addBlock(101n, [pay()]);
      chain.addBlocks(102n, 105n);
      chain.unreadable.add(101n);
      await monitor.runOnce();
      expect(chain.reads).toContain(105n);

      chain.unreadable.clear();

      await roundsUntil(() => expectStatus('seen'));
    });

    it('gives up after a few attempts and never comes back to it', async () => {
      chain.addBlocks(101n, 102n);
      chain.unreadable.add(101n);

      await roundsUntil(() => {
        expect(logs).toMatchObject([{ message: 'monitor_block_skipped', block: '101' }]);
      });
      await monitor.runOnce();

      expect(chain.reads.filter((height) => height === 101n)).toHaveLength(7);
    });

    it('tries it again after a restart', async () => {
      chain.addBlock(101n, [pay()]);
      chain.addBlock(102n);
      chain.unreadable.add(101n);
      await monitor.runOnce();
      await monitor.stop();
      chain.unreadable.clear();
      monitor = newMonitor();

      await roundsUntil(() => expectStatus('seen'));
    });

    it('is not held up by one that cannot be stored', async () => {
      chain.addBlock(101n, [pay('0xbad', { amount: -1n })]);
      chain.addBlock(102n, [pay()]);

      await roundsUntil(() => {
        expect(messages()).toContain('monitor_block_skipped');
      });

      expect(await listTransfers()).toMatchObject([{ tx_hash: '0xa' }]);
    });

    it('does not wait for one that a node is slow to send', async () => {
      const read = chain.readBlock.bind(chain);
      const slow = Promise.withResolvers<undefined>();
      vi.spyOn(chain, 'readBlock').mockImplementation(async (height, payments) => {
        if (height === 101n) await slow.promise;
        return read(height, payments);
      });
      chain.addBlock(101n);
      await monitor.stop();
      monitor = newMonitor({ pollIntervalMs: 20 });
      monitor.start();
      await sleep(100);

      chain.addBlock(102n, [pay()]);

      await eventually(() => expectStatus('seen'));
      slow.resolve(undefined);
    });
  });

  describe('after an outage', () => {
    it('reads what it missed while the nodes were down', async () => {
      chain.addBlock(101n, [pay()]);
      chain.isDown = true;
      await expect(monitor.runOnce()).rejects.toThrow('HTTP 503');
      expect(await statusOf()).toBe('waiting');

      chain.isDown = false;
      await monitor.runOnce();

      expect(await statusOf()).toBe('seen');
    });

    it('stores the payment once the database is back', async () => {
      chain.addBlock(101n, [pay()]);
      const outage = vi.spyOn(dataSource, 'query').mockRejectedValue(new Error('no connection'));
      await monitor.runOnce().catch(() => undefined);
      outage.mockRestore();

      await roundsUntil(() => expectStatus('seen'));
    });

    it('goes on where it was after a restart', async () => {
      await monitor.stop();
      chain.addBlock(101n, [pay()]);
      chain.addBlocks(102n, 180n);
      monitor = newMonitor();

      await monitor.runOnce();

      expect(await statusOf()).toBe('seen');
      expect(chain.reads).toContain(180n);
    });

    it('leaves out blocks to be at the tip again when it is far behind', async () => {
      chain.addBlocks(101n, 1_250n);

      await monitor.runOnce();

      expect(chain.reads).not.toContain(250n);
      expect(chain.reads).toEqual(expect.arrayContaining([251n, 1_250n]));
      expect(logs).toMatchObject([{ message: 'monitor_jumped', from: '100', to: '250' }]);
    });

    it('goes on where it was when Valkey comes back empty', async () => {
      chain.addBlock(101n, [pay()]);
      chain.addBlock(102n);
      await redis.flushdb();

      await monitor.runOnce();

      expect(await statusOf()).toBe('seen');
    });

    it('does not wait for the blocks that only a wrong node has', async () => {
      await monitor.stop();
      monitor = newMonitor({ retryDelayMs: 60_000 });
      chain.tipHeight = 50_000n;
      await monitor.runOnce();
      chain.addBlock(101n, [pay()]);

      await roundsUntil(() => expectStatus('seen'));
    });

    it('reads blocks that are made long after a node named them as its tip', async () => {
      chain.tipHeight = 150n;
      await roundsUntil(() => {
        expect(messages().filter((name) => name === 'monitor_block_skipped')).toHaveLength(50);
      });
      chain.tipHeight = 100n;
      await monitor.runOnce();

      chain.addBlocks(101n, 119n);
      chain.addBlock(120n, [pay()]);

      await roundsUntil(() => expectStatus('seen'));
    });

    it.each([150n, 50_000n])(
      'returns to the chain after a node named %i as its tip',
      async (tip) => {
        chain.tipHeight = tip;
        await monitor.runOnce();
        chain.addBlock(101n, [pay()]);

        await roundsUntil(() => expectStatus('seen'));
      },
    );
  });

  describe('on a chain that lists its heights', () => {
    const list =
      (...heights: bigint[]) =>
      (from: bigint, to: bigint): Promise<bigint[]> =>
        Promise.resolve(heights.filter((height) => height >= from && height <= to));

    it('comes back for the blocks that a lagging node did not list', async () => {
      chain.addBlock(101n);
      chain.addBlock(103n, [pay()]);
      chain.listHeights = list(101n);
      await monitor.runOnce();
      expect(await statusOf()).toBe('waiting');

      chain.listHeights = list(101n, 103n);
      await monitor.runOnce();

      expect(await statusOf()).toBe('seen');
      expect(chain.reads).toEqual([100n, 101n, 103n]);
    });
  });

  describe('money that only the trace of its block shows', () => {
    const sentByContract = (change: Partial<ScriptedTransfer> = {}): ScriptedTransfer =>
      pay('0xb', { isTraced: true, ...change });
    const countOf = (message: string): number =>
      messages().filter((logged) => logged === message).length;

    beforeEach(async () => {
      await monitor.stop();
      await redis.flushdb();
      chain.reads.length = 0;
      chain.tracer = chain;
      monitor = newMonitor({ pollIntervalMs: 20 });
      await monitor.runOnce();
    });

    it('counts beside what the block itself shows', async () => {
      chain.addBlock(101n, [pay('0xa', { amount: 1n }), sentByContract({ amount: 2n })]);
      chain.final = 101n;

      await monitor.runOnce();

      expect(await paymentOf()).toMatchObject({ received: '3', pending: '0' });
    });

    it('counts when it is found after the block was confirmed, and nothing in it twice', async () => {
      chain.addBlock(101n, [pay('0xa', { amount: 1n }), sentByContract({ amount: 2n })]);
      chain.final = 101n;
      chain.untraceable.add(101n);
      await monitor.runOnce();
      expect(await paymentOf()).toMatchObject({ received: '1' });

      chain.untraceable.clear();

      await roundsUntil(async () => {
        expect(await paymentOf()).toMatchObject({ received: '3', pending: '0' });
      });
    });

    it('does not count when its block was replaced while a node traced it', async () => {
      const trace = chain.traceBlock.bind(chain);
      const slow = Promise.withResolvers<undefined>();
      const slowTrace = vi
        .spyOn(chain, 'traceBlock')
        .mockImplementation(async (block, payments) => {
          const traced = await trace(block, payments);
          await slow.promise;
          return traced;
        });
      chain.addBlock(101n, [sentByContract()]);
      const readsOldBlock = monitor.runOnce();
      await eventually(() => {
        expect(slowTrace).toHaveBeenCalledTimes(1);
      });
      chain.rollBackTo(100n);
      chain.addBlocks(101n, 102n);
      const readsNewBlocks = monitor.runOnce();
      await eventually(() => {
        expect(messages()).toContain('monitor_reorg');
      });

      slow.resolve(undefined);
      await Promise.all([readsOldBlock, readsNewBlocks]);

      expect(await listTransfers()).toEqual([]);
    });

    it('is given up after a few attempts, without having its block read again', async () => {
      chain.addBlocks(101n, 103n);
      for (const height of [101n, 102n, 103n]) chain.untraceable.add(height);
      const trace = vi.spyOn(chain, 'traceBlock');

      await roundsUntil(() => {
        expect(countOf('monitor_trace_skipped')).toBe(3);
      });

      expect(trace).toHaveBeenCalledTimes(3 * 7);
      expect(chain.reads.toSorted()).toEqual([100n, 101n, 102n, 103n]);
    });

    it('is left out when a provider falls behind with its traces, but no block is', async () => {
      const trace = chain.traceBlock.bind(chain);
      vi.spyOn(chain, 'traceBlock').mockImplementation(async (block, payments) => {
        await sleep(1_000);
        return trace(block, payments);
      });
      monitor.start();
      chain.addBlocks(101n, 1_000n);
      await eventually(() => {
        expect(chain.reads).toHaveLength(901);
      }, { timeout: 20_000 });

      chain.addBlocks(1_001n, 1_200n);
      await eventually(() => {
        expect(chain.reads).toHaveLength(1_101);
      }, { timeout: 20_000 });

      expect(new Set(messages())).toEqual(new Set(['monitor_trace_skipped']));
    });

    it('is not looked for in a block that shows everything', async () => {
      const trace = vi.spyOn(chain, 'traceBlock');
      chain.needsTraces = false;
      chain.addBlock(101n);

      await monitor.runOnce();

      expect(trace).not.toHaveBeenCalled();
    });
  });

  describe('with a stream', () => {
    function openStream(from: bigint, to: bigint): Mock<BlockStreamer['stream']> {
      const stream = vi.fn<BlockStreamer['stream']>(async ({ signal, payments, onBlock }) => {
        for (let number = from; number <= to; number += 1n) {
          await onBlock(await chain.streamed(number, payments));
        }
        await once(signal, 'abort');
      });
      chain.streamer = { stream };
      return stream;
    }

    it('stores what comes while no node answers', async () => {
      chain.addBlock(101n, [pay()]);
      chain.isDown = true;
      openStream(101n, 101n);
      monitor.start();

      await eventually(() => expectStatus('seen'));
    });

    it('stays open while no node can list the blocks it left out', async () => {
      chain.listHeights = () => Promise.reject(new Error('node is down'));
      chain.addBlocks(101n, 102n);
      chain.addBlock(103n, [pay()]);
      const stream = openStream(102n, 103n);
      monitor.start();

      await eventually(() => expectStatus('seen'));
      expect(stream).toHaveBeenCalledTimes(1);
    });

    it('reads a block after a restart that it left out and no node listed before', async () => {
      const listHeights = vi.fn(() => Promise.resolve([]));
      chain.listHeights = listHeights;
      chain.addBlock(101n, [pay()]);
      chain.addBlocks(102n, 180n);
      openStream(102n, 180n);
      const saved = vi.spyOn(BlockStore.prototype, 'save');
      monitor.start();
      await eventually(() => {
        expect(saved.mock.lastCall?.[0].header.number).toBe(180n);
      });
      listHeights.mockClear();
      await eventually(() => {
        expect(listHeights.mock.calls.length).toBeGreaterThan(1);
      });
      await monitor.stop();
      delete chain.streamer;
      delete chain.listHeights;
      monitor = newMonitor();

      monitor.start();

      await eventually(() => expectStatus('seen'));
    });

    it('reads none of the blocks that came, however many there are', async () => {
      chain.addBlocks(101n, 1_300n);
      chain.tipHeight = 100n;
      openStream(101n, 1_300n);
      monitor.start();

      await eventually(() => expectCursor(1_300));
      expect(chain.reads).toEqual([100n]);
      expect(messages()).toEqual([]);
    });

    it('reads a block that it leaves out on the way', async () => {
      chain.addBlock(101n);
      chain.addBlock(102n, [pay()]);
      chain.addBlock(103n);
      chain.tipHeight = 100n;
      chain.streamer = {
        stream: async ({ signal, payments, onBlock }) => {
          await onBlock(await chain.streamed(101n, payments));
          await eventually(() => expectCursor(101));
          await onBlock(await chain.streamed(103n, payments));
          await once(signal, 'abort');
        },
      };
      monitor.start();

      await eventually(() => expectStatus('seen'));
      expect(chain.reads).toEqual([100n, 102n]);
    });

    it('leaves what comes after its end to the nodes', async () => {
      chain.addBlock(101n);
      const stream = vi
        .fn<BlockStreamer['stream']>()
        .mockRejectedValue(new Error('connection refused'))
        .mockImplementationOnce(async ({ payments, onBlock }) => {
          await onBlock(await chain.streamed(101n, payments));
        });
      chain.streamer = { stream };
      monitor.start();
      await eventually(() => {
        expect(stream.mock.calls.length).toBeGreaterThan(1);
      });

      chain.addBlock(102n, [pay()]);

      await eventually(() => expectStatus('seen'));
    });

    it('names the blocks that are too old once, though no node lists the others', async () => {
      const listHeights = vi.fn(() => Promise.reject(new Error('node is down')));
      chain.listHeights = listHeights;
      chain.addBlocks(1_999n, 2_000n);
      chain.tipHeight = 100n;
      openStream(2_000n, 2_000n);
      monitor.start();

      await eventually(() => {
        expect(listHeights.mock.calls.length).toBeGreaterThan(2);
      });
      const jumps = logs.filter(({ message }) => message === 'monitor_jumped');
      expect(jumps).toMatchObject([{ from: '100', to: '1000' }]);
    });

    it('gives up a block that no node lists once 1,000 came after it, and says so', async () => {
      chain.listHeights = () => Promise.resolve([]);
      chain.addBlocks(101n, 1_200n);
      chain.tipHeight = 100n;
      openStream(102n, 1_200n);
      monitor.start();

      await eventually(() => expectCursor(1_200));
      expect(logs).toMatchObject([{ message: 'monitor_jumped', from: '100', to: '101' }]);
    });

    it('goes on after the last block that came when it breaks', async () => {
      chain.addBlocks(101n, 102n);
      chain.tipHeight = 100n;
      const resumedAfter: (bigint | undefined)[] = [];
      chain.streamer = {
        stream: async ({ signal, payments, resumeAfter, onBlock }) => {
          resumedAfter.push(await resumeAfter());
          if (resumedAfter.length === 1) {
            await onBlock(await chain.streamed(101n, payments));
            await onBlock(await chain.streamed(102n, payments));
            await eventually(() => expectCursor(102));
            throw new Error('connection reset');
          }
          await once(signal, 'abort');
        },
      };
      monitor.start();

      await eventually(() => {
        expect(resumedAfter).toEqual([100n, 102n]);
      });
    });

    describe('while no node answers', () => {
      const resumedAfter = vi.fn();

      beforeEach(async () => {
        vi.useFakeTimers({ toFake: ['performance'] });
        chain.addBlock(101n);
        await monitor.runOnce();
        chain.isDown = true;
        resumedAfter.mockReset();
        chain.streamer = {
          stream: async ({ signal, resumeAfter }) => {
            resumedAfter(await resumeAfter());
            await once(signal, 'abort');
          },
        };
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it('goes on after the last block of this minute', async () => {
        vi.advanceTimersByTime(59_000);
        monitor.start();

        await eventually(() => {
          expect(resumedAfter).toHaveBeenCalledExactlyOnceWith(101n);
        });
      });

      it('starts at the present when no block came for a minute', async () => {
        vi.advanceTimersByTime(61_000);
        monitor.start();

        await eventually(() => {
          expect(resumedAfter).toHaveBeenCalledExactlyOnceWith(undefined);
        });
      });

      it('starts at the present after a restart', async () => {
        await monitor.stop();
        monitor = newMonitor();
        monitor.start();

        await eventually(() => {
          expect(resumedAfter).toHaveBeenCalledExactlyOnceWith(undefined);
        });
      });
    });

    it('stores streamed blocks, and reads those the stream left out or filtered too early', async () => {
      const [early, live] = [`0x${'22'.repeat(20)}`, `0x${'33'.repeat(20)}`];
      await addPayment(early);
      await addPayment(live);
      const stream: BlockStreamer['stream'] = async ({
        signal,
        payments,
        onBlock,
        resumeAfter,
      }) => {
        expect(await resumeAfter()).toBe(100n);
        chain.addBlock(101n, [pay()]);
        chain.addBlock(102n, [pay('0xb', { to: early })]);
        chain.addBlock(103n, [pay('0xc', { to: live })]);
        chain.tipHeight = 100n;
        chain.incomplete.add(102n);
        const early102 = await chain.streamed(102n, payments);
        chain.incomplete.clear();
        await onBlock(early102);
        await onBlock(await chain.streamed(103n, payments));
        await once(signal, 'abort');
      };
      chain.streamer = { stream };
      chain.final = 103n;
      monitor.start();

      await eventually(
        async () => {
          expect(await Promise.all([DEPOSIT, early, live].map(statusOf))).toEqual([
            'paid',
            'paid',
            'paid',
          ]);
        },
        { timeout: 15_000 },
      );
      expect(chain.reads.toSorted()).toEqual([100n, 101n, 102n]);
    });

    it('reads a block that it could not store as it came, and tells why', async () => {
      chain.streamer = {
        stream: async ({ signal, payments, onBlock }) => {
          chain.addBlock(101n, [pay()]);
          const block = await chain.streamed(101n, payments);
          const candidates = block.candidates.map((credit) => ({ ...credit, amount: -1n }));
          await onBlock({ ...block, candidates });
          await once(signal, 'abort');
        },
      };
      monitor.start();

      await eventually(() => expectStatus('seen'));
      expect(logs).toMatchObject([
        {
          message: 'monitor_streamed_block_unsaved',
          block: '101',
          error: expect.any(Object) as object,
        },
      ]);
    });

    it('comes back for a block that no node could list when the stream left it out', async () => {
      let listed = 101n;
      chain.listHeights = (from, to) =>
        Promise.resolve([101n, 102n, 103n].filter((n) => n >= from && n <= to && n <= listed));
      chain.streamer = {
        stream: async ({ signal, payments, onBlock }) => {
          chain.addBlock(101n);
          chain.addBlock(102n, [pay()]);
          chain.addBlock(103n);
          chain.addBlock(104n);
          chain.tipHeight = 100n;
          await onBlock(await chain.streamed(103n, payments));
          listed = 103n;
          await onBlock(await chain.streamed(104n, payments));
          await once(signal, 'abort');
        },
      };
      monitor.start();

      await eventually(() => expectStatus('seen'));
      expect(chain.reads.toSorted()).toEqual([100n, 101n, 102n]);
    });

    it('fills gaps after a node named a tip far above the chain', async () => {
      await rewindTo(50_000);
      chain.tipHeight = 50_000n;
      chain.streamer = {
        stream: async ({ signal, payments, onBlock }) => {
          chain.addBlock(101n, [pay()]);
          chain.addBlock(102n);
          await onBlock(await chain.streamed(102n, payments));
          await once(signal, 'abort');
        },
      };
      monitor.start();

      await eventually(() => expectStatus('seen'));
    });

    it('goes on polling at the same pace while streams keep breaking', async () => {
      const opened = vi.fn(() => Promise.reject(new Error('connection reset')));
      chain.streamer = { stream: opened };
      await monitor.stop();
      monitor = newMonitor({ pollIntervalMs: 20 });
      monitor.start();

      await eventually(() => {
        expect(opened.mock.calls.length).toBeGreaterThan(12);
      });
      chain.addBlock(101n, [pay()]);
      await eventually(async () => {
        expect(await statusOf()).toBe('seen');
      });
    });
  });
});
