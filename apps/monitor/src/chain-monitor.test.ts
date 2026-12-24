import { once } from 'node:events';
import { RegistryProvider } from '@app/chain';
import { createAppDataSource } from '@app/db';
import { createLogger } from '@app/domain';
import { CORE_TERM_TAGS, FAMILY_CODES, decodeId, digest, encodeId } from '@zkpay/core';
import { schemeConstants } from '@zkpay/family-evm';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
    vi.useFakeTimers({ toFake: ['Date'] });
    await dataSource.query(
      'TRUNCATE events, transfers, operator_txs, payments, monitor_cursors CASCADE',
    );
    await addPayment(DEPOSIT);
    logs = [];
    chain = new ScriptedChain(BASE);
    chain.addBlock(100n);
    monitor = newMonitor();
    await monitor.runOnce();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await monitor.stop();
  });

  afterAll(async () => {
    await dataSource.query(
      'TRUNCATE events, transfers, operator_txs, payments, monitor_cursors CASCADE',
    );
    await redis.quit();
    await dataSource.destroy();
  });

  function newMonitor(options: { readonly pollIntervalMs?: number } = {}): ChainMonitor {
    const sink = (line: string): void => {
      logs.push(JSON.parse(line) as (typeof logs)[number]);
    };
    return new ChainMonitor({
      adapter: chain,
      dataSource,
      redis,
      registry,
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

  async function statusOf(address = DEPOSIT): Promise<string | undefined> {
    const [row] = await dataSource.query<{ status: string }[]>(
      'SELECT status FROM payments WHERE watch_address = $1',
      [address],
    );
    return row?.status;
  }

  const listTransfers = (): Promise<object[]> =>
    dataSource.query(
      `SELECT tx_hash, block_number::int AS block, status, match FROM transfers ORDER BY tx_hash`,
    );

  async function runForMinutes(minutes: number): Promise<void> {
    for (let second = 0; second < minutes * 60; second += 2) {
      vi.advanceTimersByTime(2_000);
      await monitor.runOnce().catch(() => undefined);
    }
  }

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

    it('is stored once when its block is read again', async () => {
      chain.addBlock(101n, [pay()]);
      chain.final = 101n;
      await monitor.runOnce();
      await dataSource.query('UPDATE monitor_cursors SET tip_block = 100');
      await monitor.stop();
      monitor = newMonitor();

      await monitor.runOnce();

      expect(chain.reads.filter((height) => height === 101n)).toHaveLength(2);
      expect(await listTransfers()).toHaveLength(1);
      expect(await statusOf()).toBe('paid');
    });
  });

  describe('a confirmed payment', () => {
    it('counts its confirmations from the tip', async () => {
      chain.addBlock(101n, [pay()]);
      chain.addBlocks(102n, 110n);
      chain.final = 101n;
      vi.advanceTimersByTime(60_000);
      await monitor.runOnce();

      expect(
        await dataSource.query('SELECT confirmations, confirmations_required FROM transfers'),
      ).toEqual([{ confirmations: 10, confirmations_required: null }]);
    });

    it('stays confirmed when its block is read again', async () => {
      chain.addBlock(101n, [pay()]);
      chain.final = 101n;
      await monitor.runOnce();
      await monitor.stop();
      await dataSource.query('UPDATE monitor_cursors SET tip_block = 100');
      chain.unprovable.add(101n);
      monitor = newMonitor();

      await monitor.runOnce();

      expect(await listTransfers()).toMatchObject([{ status: 'confirmed' }]);
      expect(await statusOf()).toBe('paid');
    });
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

    it('finds a payment that is new in a replaced block', async () => {
      chain.addBlock(101n, [pay('0xb')]);
      chain.addBlock(102n);
      chain.final = 102n;

      await monitor.runOnce();

      expect(await listTransfers()).toMatchObject([
        { tx_hash: '0xa', status: 'dropped' },
        { tx_hash: '0xb', status: 'confirmed' },
      ]);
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
      await monitor.runOnce();
      vi.advanceTimersByTime(2_000);
      await monitor.runOnce();
      expect(await statusOf()).toBe('paid');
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

    it('finds a dropped payment in the block it moved to', async () => {
      chain.rollBackTo(100n);
      chain.addBlocks(101n, 102n);
      chain.addBlock(103n, [pay()]);
      chain.unreadable.add(103n);
      chain.final = 101n;
      await monitor.runOnce();
      expect(await listTransfers()).toMatchObject([{ status: 'dropped' }]);
      chain.unreadable.clear();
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
      expect(chain.reads.at(-1)).toBe(105n);

      chain.unreadable.clear();
      vi.advanceTimersByTime(2_000);
      await monitor.runOnce();

      expect(await statusOf()).toBe('seen');
    });

    it('gives up after a few minutes and never comes back to it', async () => {
      chain.addBlocks(101n, 102n);
      chain.unreadable.add(101n);

      await runForMinutes(5);

      expect(chain.reads.filter((height) => height === 101n)).toHaveLength(6);
      expect(logs.filter(({ message }) => message === 'monitor_block_skipped')).toMatchObject([
        { block: '101' },
      ]);
    });

    it('tries it again after a restart', async () => {
      chain.addBlock(101n, [pay()]);
      chain.addBlock(102n);
      chain.unreadable.add(101n);
      await monitor.runOnce();
      await monitor.stop();
      chain.unreadable.clear();
      monitor = newMonitor();

      await monitor.runOnce();

      expect(await statusOf()).toBe('seen');
    });

    it('reads one again that came without some of its payments', async () => {
      chain.addBlock(101n, [pay()]);
      chain.incomplete.add(101n);
      await monitor.runOnce();
      expect(await statusOf()).toBe('waiting');

      chain.incomplete.clear();
      vi.advanceTimersByTime(2_000);
      await monitor.runOnce();

      expect(await statusOf()).toBe('seen');
    });

    it('is not held up by one that cannot be stored', async () => {
      chain.addBlock(101n, [pay('0xbad', { amount: -1n })]);
      chain.addBlock(102n, [pay()]);

      await runForMinutes(5);

      expect(await listTransfers()).toMatchObject([{ tx_hash: '0xa' }]);
      expect(messages()).toContain('monitor_block_skipped');
    });
  });

  describe('after an outage', () => {
    it('reads what it missed while the nodes were down', async () => {
      chain.addBlock(101n, [pay()]);
      chain.isDown = true;
      await runForMinutes(10);
      expect(await statusOf()).toBe('waiting');

      chain.isDown = false;
      await monitor.runOnce();

      expect(await statusOf()).toBe('seen');
    });

    it('does not count the time the database was down against any block', async () => {
      chain.addBlock(101n, [pay()]);
      const outage = vi.spyOn(dataSource, 'query').mockRejectedValue(new Error('no connection'));
      await runForMinutes(10);
      outage.mockRestore();

      await monitor.runOnce();

      expect(await statusOf()).toBe('seen');
      expect(messages()).not.toContain('monitor_block_skipped');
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

    it.each([150n, 50_000n])('returns to the chain after a node named %i as its tip', async (tip) => {
      chain.tipHeight = tip;
      await monitor.runOnce();
      chain.addBlock(101n, [pay()]);

      await monitor.runOnce();

      expect(await statusOf()).toBe('seen');
    });
  });

  describe('on a chain that lists its heights', () => {
    const list = (...heights: bigint[]) => (from: bigint, to: bigint): Promise<bigint[]> =>
      Promise.resolve(heights.filter((height) => height >= from && height <= to));

    it('reads every block that the list of a lagging node left out', async () => {
      chain.listHeights = list(105n);
      chain.addBlock(102n, [pay()]);
      chain.addBlock(103n);
      chain.addBlock(105n);

      await monitor.runOnce();

      expect(await statusOf()).toBe('seen');
      expect(chain.reads).toEqual([100n, 105n, 103n, 102n]);
    });

    it('sees a reorg although the replaced blocks could not be listed at first', async () => {
      chain.addBlock(101n);
      await monitor.runOnce();
      chain.rollBackTo(100n);
      chain.addBlock(101n, [pay()]);
      chain.addBlock(102n);
      const heights = list(100n, 101n, 102n);
      chain.listHeights = vi
        .fn(heights)
        .mockImplementationOnce(heights)
        .mockRejectedValueOnce(new Error('HTTP 503'));
      await expect(monitor.runOnce()).rejects.toThrow('HTTP 503');

      await monitor.runOnce();

      expect(await statusOf()).toBe('seen');
    });
  });

  describe('with a stream', () => {
    beforeEach(() => {
      vi.useRealTimers();
    });

    it('stores streamed blocks, and reads those the stream left out or filtered too early', async () => {
      const [early, live] = [`0x${'22'.repeat(20)}`, `0x${'33'.repeat(20)}`];
      await addPayment(early);
      await addPayment(live);
      chain.streamBlocks = async ({ signal, payments, onBlock, resumeAfter }) => {
        expect(resumeAfter()).toBe(100n);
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
      expect(chain.reads).toEqual([100n, 101n, 102n]);
    });

    it('goes on polling at the same pace while streams keep breaking', async () => {
      chain.streamBlocks = () => Promise.reject(new Error('connection reset'));
      const opened = vi.spyOn(chain, 'streamBlocks');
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
