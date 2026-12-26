import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { RegistryProvider } from '@app/chain';
import { createAppDataSource } from '@app/db';
import { createLogger } from '@app/domain';
import { CORE_TERM_TAGS, FAMILY_CODES, decodeId, digest, encodeId } from '@zkpay/core';
import { schemeConstants } from '@zkpay/sdk/evm';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BlockStreamer } from './families/adapter.js';
import { ScriptedChain, type ScriptedTransfer } from '../../../test/scripted-chain.js';
import { ChainMonitor } from './chain-monitor.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const BASE = 'eip155:8453';
const ETHEREUM = 'eip155:1';
const USDC = `${BASE}/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`;
const DEPOSIT = `0x${'11'.repeat(20)}`;
const PRICE = 2_000_000n;

interface StoredPayment {
  readonly status: string;
  readonly received: string;
  readonly pending: string;
  readonly version: number;
}

describe('ChainMonitor', () => {
  const registry = new RegistryProvider({ nodeEnv: 'test' }).client;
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
    await dataSource.query(
      'TRUNCATE events, transfers, operator_txs, payments CASCADE',
    );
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
    await dataSource.query(
      'TRUNCATE events, transfers, operator_txs, payments CASCADE',
    );
    await redis.quit();
    await dataSource.destroy();
  });

  function newMonitor(options: { readonly pollIntervalMs?: number; readonly retryDelayMs?: number } = {}): ChainMonitor {
    const sink = (line: string): void => {
      logs.push(JSON.parse(line) as (typeof logs)[number]);
    };
    return new ChainMonitor({
      adapter: chain,
      dataSource,
      redis,
      registry,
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
         destination, destination_caip10, nonce, asset, amount, deposit_bytes, deposit_address,
         watch_address, ref, kind, livemode, registered_via)
       VALUES ($1, $2, 'eip155', 1, '\\x01', $3, '\\x01', '\\x01', 'to',
         decode(repeat('00', 16), 'hex'), $4, $5, $6, $7, $7, 'ref', 'single', true, 'anonymous')`,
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
      `SELECT status, received_confirmed AS received, received_pending AS pending,
              state_version AS version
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
  const eventually = (check: () => Promise<void> | void): Promise<void> =>
    vi.waitFor(
      async () => {
        await monitor.runOnce().catch(() => undefined);
        await check();
      },
      { timeout: 10_000, interval: 20 },
    );

  const expectStatus = async (status: string): Promise<void> => {
    expect(await statusOf()).toBe(status);
  };

  const rewindTo = (height: number): Promise<unknown> =>
    redis.set(`zkpay:monitor:cursor:${BASE}`, height);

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
      const elsewhere = `0x${'22'.repeat(20)}`;
      await addPayment(elsewhere, ETHEREUM);
      chain.addBlock(101n, [pay('0xa', { to: elsewhere })]);
      chain.final = 101n;
      await monitor.runOnce();

      expect(await listTransfers()).toMatchObject([{ match: 'wrong_network' }]);
      expect(await statusOf(elsewhere)).not.toBe('paid');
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

  it('counts money that is found in a final block later, and nothing in it twice', async () => {
    chain.addBlock(101n, [pay('0xa', { amount: 1n }), pay('0xb', { amount: 2n })]);
    chain.incomplete.add(101n);
    chain.final = 101n;
    await monitor.runOnce();
    expect(await paymentOf()).toMatchObject({ received: '1' });

    chain.incomplete.clear();

    await eventually(async () => {
      expect(await paymentOf()).toMatchObject({ received: '3', pending: '0' });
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
    const readOperatorTx = (): Promise<object[]> =>
      dataSource.query('SELECT status, included_block::int AS block FROM operator_txs');

    beforeEach(() => {
      chain.addBlock(101n, [pay()]);
      chain.addBlock(102n, [pay('0xb', { isSweep: true })]);
      chain.final = 101n;
    });

    const addOperatorTx = (status: string): Promise<unknown> =>
      dataSource.query(
        `INSERT INTO operator_txs (network, signer_address, purpose, unsigned, raw_tx, tx_hash,
           status, digests, included_block)
         VALUES ($1, '0x', 'sweep', '\\x01', '\\x01', '0xB', $2, '{}',
           CASE WHEN $2 = 'included' THEN 102 END)`,
        [BASE, status],
      );

    it('settles the payment once it is final', async () => {
      await addOperatorTx('broadcast');
      await monitor.runOnce();
      expect(await readOperatorTx()).toEqual([{ status: 'broadcast', block: null }]);

      chain.final = 102n;
      await monitor.runOnce();

      expect(await readOperatorTx()).toEqual([{ status: 'included', block: 102 }]);
      expect(
        await dataSource.query('SELECT settlement_status FROM payments'),
      ).toEqual([{ settlement_status: 'forwarded' }]);
    });

    it('is tracked again when the final chain left it out', async () => {
      await addOperatorTx('included');
      await monitor.runOnce();
      chain.rollBackTo(101n);
      chain.addBlock(102n);
      chain.final = 102n;

      await monitor.runOnce();

      expect(await readOperatorTx()).toEqual([{ status: 'broadcast', block: null }]);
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
      const other = `0x${'22'.repeat(20)}`;
      await addPayment(other);
      chain.addBlock(101n, [pay('0xa', { to: other })]);
      chain.addBlock(102n);
      chain.final = 102n;

      await monitor.runOnce();

      expect(await statusOf()).toBe('waiting');
      expect(await statusOf(other)).toBe('paid');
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
      await eventually(() => expectStatus('paid'));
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

    it('finds the payment after a lagging node gave the old block again', async () => {
      chain.lagOnce(101n);
      chain.rollBackTo(100n);
      chain.addBlock(101n, [pay()]);
      chain.addBlock(102n);
      await monitor.runOnce();
      await expectPaid();
    });

    it('finds a new payment after a lagging node gave the old block again', async () => {
      chain.addBlock(102n);
      await monitor.runOnce();
      chain.lagOnce(102n);
      chain.rollBackTo(101n);
      chain.addBlock(102n, [pay('0xb')]);
      chain.addBlock(103n);

      await eventually(async () => {
        expect(await listTransfers()).toMatchObject([{ tx_hash: '0xa' }, { tx_hash: '0xb' }]);
      });
    });

    it('finds a new payment when the old block was read together with the next one', async () => {
      const expected: { tx_hash: string }[] = [];
      for (let height = 102n; height <= 160n; height += 2n) {
        const txHash = `0xb${height.toString(10)}`;
        expected.push({ tx_hash: txHash });
        chain.addBlock(height);
        chain.lagOnce(height);
        chain.rollBackTo(height - 1n);
        chain.addBlock(height, [pay(txHash)]);
        chain.addBlock(height + 1n);
      }

      await eventually(async () => {
        expect(await listTransfers()).toMatchObject([{ tx_hash: '0xa' }, ...expected]);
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
    vi.spyOn(chain, 'finalBlockHash').mockResolvedValue(null);
    chain.final = 101n;

    await monitor.runOnce();

    expect(await listTransfers()).toMatchObject([{ status: 'dropped' }]);
    expect(await statusOf()).toBe('waiting');
  });

  it('leaves the transfers of other networks alone', async () => {
    chain.addBlock(101n, [pay()]);
    await monitor.runOnce();
    await dataSource.query('UPDATE transfers SET network = $1', [ETHEREUM]);
    chain.final = 101n;

    await monitor.runOnce();

    expect(await listTransfers()).toMatchObject([{ status: 'detected' }]);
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

      chain.unprovable.clear();
      await monitor.runOnce();
      expect(await statusOf()).toBe('paid');
    });
  });

  describe('when a block cannot be processed', () => {
    it('goes on with the next ones and finds the payment when it can be read again', async () => {
      chain.addBlock(101n, [pay()]);
      chain.addBlocks(102n, 105n);
      chain.unreadable.add(101n);
      await monitor.runOnce();
      expect(chain.reads).toContain(105n);

      chain.unreadable.clear();

      await eventually(() => expectStatus('seen'));
    });

    it('gives up after a few attempts and never comes back to it', async () => {
      chain.addBlocks(101n, 102n);
      chain.unreadable.add(101n);

      await eventually(() => {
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

      await eventually(() => expectStatus('seen'));
    });

    it('reads one again that came without some of its payments', async () => {
      chain.addBlock(101n, [pay()]);
      chain.incomplete.add(101n);
      await monitor.runOnce();
      expect(await statusOf()).toBe('waiting');

      chain.incomplete.clear();

      await eventually(() => expectStatus('seen'));
    });

    it('is not held up by one that cannot be stored', async () => {
      chain.addBlock(101n, [pay('0xbad', { amount: -1n })]);
      chain.addBlock(102n, [pay()]);

      await eventually(() => {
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

      await vi.waitFor(() => expectStatus('seen'));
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

      await eventually(() => expectStatus('seen'));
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

      await eventually(() => expectStatus('seen'));
    });

    it('reads blocks that are made long after a node named them as its tip', async () => {
      chain.tipHeight = 150n;
      await eventually(() => {
        expect(messages().filter((name) => name === 'monitor_block_skipped')).toHaveLength(50);
      });
      chain.tipHeight = 100n;
      await monitor.runOnce();

      chain.addBlocks(101n, 119n);
      chain.addBlock(120n, [pay()]);

      await eventually(() => expectStatus('seen'));
    });

    it.each([150n, 50_000n])('returns to the chain after a node named %i as its tip', async (tip) => {
      chain.tipHeight = tip;
      await monitor.runOnce();
      chain.addBlock(101n, [pay()]);

      await eventually(() => expectStatus('seen'));
    });
  });

  describe('on a chain that lists its heights', () => {
    const list = (...heights: bigint[]) => (from: bigint, to: bigint): Promise<bigint[]> =>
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

  describe('with a stream', () => {
    it('stores streamed blocks, and reads those the stream left out or filtered too early', async () => {
      const [early, live] = [`0x${'22'.repeat(20)}`, `0x${'33'.repeat(20)}`];
      await addPayment(early);
      await addPayment(live);
      const stream: BlockStreamer['stream'] = async ({ signal, payments, onBlock, resumeAfter }) => {
        expect(await resumeAfter()).toBe(100n);
        chain.addBlock(101n, [pay()]);
        chain.addBlock(102n, [pay('0xb', { to: early })]);
        chain.addBlock(103n, [pay('0xc', { to: live })]);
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

      await vi.waitFor(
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
          await onBlock(await chain.streamed(103n, payments));
          listed = 103n;
          await onBlock(await chain.streamed(104n, payments));
          await once(signal, 'abort');
        },
      };
      monitor.start();

      await vi.waitFor(() => expectStatus('seen'));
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

      await vi.waitFor(() => expectStatus('seen'), 5_000);
    });

    it('goes on polling at the same pace while streams keep breaking', async () => {
      const opened = vi.fn(() => Promise.reject(new Error('connection reset')));
      chain.streamer = { stream: opened };
      await monitor.stop();
      monitor = newMonitor({ pollIntervalMs: 20 });
      monitor.start();

      await vi.waitFor(() => {
        expect(opened.mock.calls.length).toBeGreaterThan(12);
      }, 3_000);
      chain.addBlock(101n, [pay()]);
      await vi.waitFor(async () => {
        expect(await statusOf()).toBe('seen');
      });
    });
  });
});
