import { RegistryProvider } from '@app/chain';
import type { PaymentEntity } from '@app/db';
import { createLogger } from '@app/domain';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { pad, toHex, type Hex } from 'viem';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../../../test/eventually.js';
import { EvmChain, type TokenTransfer } from '../../../test/evm-chain.js';
import { startEvmNodes, type EvmNodes } from '../../../test/evm-nodes.js';
import { NETWORK, USDC, insertPayment } from '../../../test/payments.js';
import { REDIS_URL, openEmptyDatabase } from '../../../test/stores.js';
import { createEvmAdapter } from './adapters/evm/evm-adapter.js';
import { ChainMonitor } from './core/chain-monitor.js';

const CONFIRMATIONS = 100;

describe('the monitor on an EVM chain where one provider lies', () => {
  const registry = new RegistryProvider().client;
  let dataSource: DataSource;
  let redis: Redis;
  let honest: EvmChain;
  let lying: EvmChain;
  let nodes: EvmNodes | undefined;
  let monitor: ChainMonitor | undefined;
  let payment: PaymentEntity;
  let transfer: TokenTransfer;
  let logged: string[];

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
    redis = new Redis(REDIS_URL);
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE events, transfers, payments CASCADE');
    await redis.flushdb();
    payment = await insertPayment(dataSource);
    transfer = {
      txHash: `0x${'e1'.repeat(32)}`,
      token: USDC.split(':').at(-1) as Hex,
      to: payment.depositAddress as Hex,
      amount: BigInt(payment.amount ?? 0),
    };
    honest = EvmChain.ofLength(200);
    lying = EvmChain.ofLength(0);
    lying.showSameAs(honest);
    logged = [];
  });

  afterEach(async () => {
    await monitor?.stop();
    nodes?.close();
  });

  afterAll(async () => {
    await redis.quit();
    await dataSource.destroy();
  });

  /** The position decides who sends the blocks and who is asked first about them. */
  const startWithLiarAt = (position: number): Promise<ChainMonitor> =>
    start([honest, honest, honest].with(position, lying));

  async function start(chains: readonly EvmChain[]): Promise<ChainMonitor> {
    nodes = await startEvmNodes(NETWORK, chains.map((chain) => chain.answers()));
    monitor = new ChainMonitor({
      adapter: createEvmAdapter({ network: NETWORK, pool: nodes.pool, registry }),
      dataSource,
      redis,
      registry,
      pollIntervalMs: 20,
      retryDelayMs: 20,
      logger: createLogger('test', {
        sink: (line) => logged.push((JSON.parse(line) as { message: string }).message),
      }),
    });
    await monitor.runOnce();
    return monitor;
  }

  async function readStatus(): Promise<string | undefined> {
    const [row] = await dataSource.query<{ status: string }[]>('SELECT status FROM payments');
    return row?.status;
  }

  const countTransfers = async (): Promise<number> =>
    (await dataSource.query<object[]>('SELECT FROM transfers')).length;

  describe.each([0, 1, 2])('at position %i', (position) => {
    it('cannot invent a payment', async () => {
      const running = await startWithLiarAt(position);
      honest.addBlock();
      lying.addBlock(transfer);
      honest.addBlocks(CONFIRMATIONS);
      lying.addBlocks(CONFIRMATIONS);

      await running.runOnce();
      await running.runOnce();

      expect(await countTransfers()).toBe(0);
      expect(await readStatus()).toBe('waiting');
    });

    it('cannot have a payment confirmed early', async () => {
      const running = await startWithLiarAt(position);
      honest.addBlock(transfer);
      lying.showSameAs(honest);
      lying.addBlocks(CONFIRMATIONS);
      await eventually(async () => {
        await running.runOnce();
        expect(await readStatus()).toBe('seen');
      });

      honest.addBlocks(CONFIRMATIONS - 1);
      await running.runOnce();
      expect(await readStatus()).toBe('seen');

      honest.addBlock();
      await running.runOnce();
      expect(await readStatus()).toBe('paid');
    });

    it('cannot have a payment dropped', async () => {
      const running = await startWithLiarAt(position);
      honest.addBlock(transfer);
      lying.showSameAs(honest);
      await running.runOnce();
      expect(await readStatus()).toBe('seen');

      lying.changeNewest({ transfers: [], hash: `0x${'66'.repeat(32)}` });
      lying.addBlocks(CONFIRMATIONS);
      honest.addBlocks(CONFIRMATIONS);
      await running.runOnce();

      expect(await readStatus()).toBe('paid');
    });

    it('cannot move a payment to another time', async () => {
      const running = await startWithLiarAt(position);
      honest.addBlock(transfer);
      lying.showSameAs(honest);
      const time = new Date(Date.now() - 3_600_000);
      lying.changeNewest({ time });

      await running.runOnce();

      expect(
        await dataSource.query('SELECT FROM transfers WHERE block_time <= $1', [time]),
      ).toEqual([]);
    });
  });

  it('cannot push the honest provider into its rate limit and invent payments then', async () => {
    const running = await start([lying, honest]);
    honest.addBlock();
    lying.addBlock(
      ...Array.from({ length: 60 }, (_, index) => ({
        ...transfer,
        txHash: pad(toHex(index + 1)),
      })),
    );
    const startedAt = performance.now();
    let served = 0;
    const [, honestNode] = nodes?.servers ?? [];
    if (honestNode === undefined) throw new Error('There is no honest node');
    honestNode.refuse = (calls) => {
      served += calls;
      const allowed = 25 * (1 + (performance.now() - startedAt) / 1_000);
      return served > allowed ? { status: 429 } : undefined;
    };
    await running.runOnce();
    honest.addBlocks(CONFIRMATIONS);
    lying.addBlocks(CONFIRMATIONS);

    await eventually(async () => {
      await running.runOnce();
      expect(logged).toContain('monitor_block_skipped');
    });

    expect(await countTransfers()).toBe(0);
  });

  it('reports the payment that one provider invents', async () => {
    const running = await startWithLiarAt(0);
    honest.addBlock();
    lying.addBlock(transfer);

    await eventually(async () => {
      await running.runOnce();
      expect(logged).toContain('monitor_payment_disputed');
    });
    expect(await countTransfers()).toBe(0);
  });
});
