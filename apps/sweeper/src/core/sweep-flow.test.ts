import { randomBytes } from 'node:crypto';
import { OperatorTxEntity, UnsweptBalanceEntity, createRedisClient, type PaymentEntity } from '@app/db';
import { createLogger } from '@app/domain';
import { SigningPolicyError } from '@app/signing';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../../../../test/eventually.js';
import {
  NETWORK,
  USDC,
  arrivalAt,
  insertPayment,
  recordTransfers,
} from '../../../../test/payments.js';
import { REDIS_URL, openEmptyDatabase } from '../../../../test/stores.js';
import type { PreparedItem, PreparedTx, TxAdapter } from './adapter.js';
import { SweepEconomics } from './economics.js';
import { SweepEngine } from './sweep-engine.js';
import { NetworkSweeper } from './sweep-flow.js';
import { SweepLease } from './sweep-lease.js';
import { SweepStore } from './sweep-store.js';

const WALLET = `0x${'22'.repeat(20)}`;
const WORTH = '2000000';

describe('NetworkSweeper with the real queue', () => {
  let dataSource: DataSource;
  let redis: Redis;
  let anchor: Buffer;
  let activeSweepers: NetworkSweeper[];
  let logs: { readonly message: string; readonly [k: string]: unknown }[];

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
    redis = createRedisClient(REDIS_URL);
  });

  beforeEach(async () => {
    activeSweepers = [];
    logs = [];
    await redis.flushdb();
    await dataSource.query('TRUNCATE payments, operator_txs CASCADE');
    const sample = await insertPayment(dataSource);
    anchor = sample.anchor;
    await dataSource.query('TRUNCATE payments CASCADE');
  });

  afterEach(async () => {
    await Promise.all(activeSweepers.splice(0).map((s) => s.stop()));
  });

  afterAll(async () => {
    await Promise.all([redis.quit(), dataSource.destroy()]);
  });

  async function pay(count: number): Promise<PaymentEntity[]> {
    const payments: PaymentEntity[] = [];
    for (let i = 0; i < count; i += 1) {
      const payment = await insertPayment(dataSource, { anchor });
      await recordTransfers(dataSource, payment, arrivalAt(payment, { amount: WORTH }));
      payments.push(payment);
    }
    return payments;
  }

  function startSweeper(
    adapter: TxAdapter,
    overrides: Partial<{
      pollMs: number;
      batchSize: number;
      maxBatchAttempts: number;
      batchRetryDelayMs: number;
    }> = {},
  ): NetworkSweeper {
    const logger = createLogger('test', {
      sink: (line) => logs.push(JSON.parse(line) as (typeof logs)[number]),
    });
    const store = new SweepStore(dataSource, NETWORK, logger);
    const economics = new SweepEconomics({
      network: NETWORK,
      registry: createRegistryClient(getSnapshot()),
      redis,
      margin: 1.5,
      logger,
    });
    const engine = new SweepEngine({
      network: NETWORK,
      adapter,
      store,
      economics,
      anchors: [anchor],
      logger,
      batchSize: overrides.batchSize ?? 20,
      inFlightPollMs: 50,
    });
    const sweeper = new NetworkSweeper({
      network: NETWORK,
      redis,
      lease: new SweepLease(redis, NETWORK, 'ours'),
      engine,
      pollMs: overrides.pollMs ?? 300_000,
      maxBatchAttempts: overrides.maxBatchAttempts ?? 5,
      batchRetryDelayMs: overrides.batchRetryDelayMs ?? 30,
      logger,
    });
    activeSweepers.push(sweeper);
    sweeper.start();
    return sweeper;
  }

  function instantAdapter(change: Partial<TxAdapter> = {}): TxAdapter {
    return {
      network: NETWORK,
      capabilities: {
        maxBatchSize: 2,
        workerConcurrency: 1,
        accountModel: 'nonce',
        supportsReplacement: false,
        supportsCancel: false,
        synchronousFinality: true,
      },
      getSignerAddress: () => Promise.resolve(WALLET),
      getAccountState: () => Promise.resolve({ spendableNative: 10n ** 18n }),
      simulate: (item) =>
        Promise.resolve({
          kind: 'ready',
          prepared: {
            item,
            onChainAmount: BigInt(WORTH),
            estimatedCostNative: 10n,
          },
        }),
      prepareTx: () =>
        Promise.resolve({
          feeCap: 100n,
          sign: () =>
            Promise.resolve({
              signerAddress: WALLET,
              nonce: null,
              rawTx: Buffer.from('ok'),
              txHash: `0x${randomBytes(32).toString('hex')}`,
              feeCap: 100n,
            }),
        }),
      broadcast: (_raw, txHash) =>
        Promise.resolve({ kind: 'finalized', outcome: { txHash, succeeded: true } }),
      getTransactionStatus: ([tx]) =>
        Promise.resolve({ kind: 'mined', outcome: { txHash: tx?.txHash ?? '', succeeded: true } }),
      ...change,
    };
  }

  async function finishTick(sweeper: NetworkSweeper): Promise<void> {
    const runs = new Queue(sweeper.runsQueueName, { connection: redis, skipVersionCheck: true });
    await sweeper.triggerTick('tick-of-the-test');
    await eventually(async () => {
      expect(await runs.getJob('tick-of-the-test')).toBeUndefined();
    });
    await runs.close();
  }

  it('sweeps nothing while another sweeper has the lease', async () => {
    await pay(1);
    const lease = new SweepLease(redis, NETWORK, 'theirs');
    await lease.renew();
    const sweeper = startSweeper(instantAdapter());

    await finishTick(sweeper);
    expect(logs).toEqual([]);

    await lease.release();
    await finishTick(sweeper);
    await eventually(async () => {
      expect(await dataSource.getRepository(OperatorTxEntity).count()).toBe(1);
    });
  });

  it('logs why a tick failed, as when the signer refuses to raise a fee', async () => {
    await dataSource.getRepository(OperatorTxEntity).insert({
      network: NETWORK,
      signerAddress: WALLET,
      nonce: '0',
      purpose: 'sweep',
      rawTx: Buffer.from('waiting'),
      txHash: `0x${randomBytes(32).toString('hex')}`,
      feeCap: '100',
      status: 'broadcast',
      digests: [],
      broadcastAt: new Date(Date.now() - 60_000),
    });
    const refusal = new SigningPolicyError('replace_bump_too_small', 'It has to offer more');

    startSweeper(
      instantAdapter({
        capabilities: { ...instantAdapter().capabilities, supportsReplacement: true },
        getTransactionStatus: () => Promise.resolve({ kind: 'pending', shouldResend: false }),
        buildReplacement: () => Promise.reject(refusal),
      }),
    );

    await eventually(() => {
      expect(logs).toContainEqual(
        expect.objectContaining({
          level: 'warn',
          message: 'sweep_tick_failed',
          network: NETWORK,
          job: 'tick',
          error: { name: refusal.name, message: refusal.message, code: refusal.code },
        }),
      );
    });
  });

  it('sweeps 65 EVM payments in batches of 20, one after the other', async () => {
    await pay(65);
    let activeBroadcasts = 0;
    let peakConcurrency = 0;
    let nextNonce = 0n;
    const submittedNonces: bigint[] = [];
    const batchSizes: number[] = [];

    const adapter: TxAdapter = {
      network: NETWORK,
      capabilities: {
        maxBatchSize: 20,
        workerConcurrency: 1,
        accountModel: 'nonce',
        supportsReplacement: true,
        supportsCancel: true,
        synchronousFinality: false,
      },
      getSignerAddress: () => Promise.resolve(WALLET),
      getAccountState: () => Promise.resolve({ spendableNative: 10n ** 18n }),
      simulate: (item) =>
        Promise.resolve({
          kind: 'ready',
          prepared: {
            item,
            onChainAmount: BigInt(WORTH),
            estimatedCostNative: 10n,
          },
        }),
      prepareTx: (items: readonly PreparedItem[]): Promise<PreparedTx> =>
        Promise.resolve({
          feeCap: 100n,
          sign: () => {
            const nonce = nextNonce;
            nextNonce += 1n;
            submittedNonces.push(nonce);
            batchSizes.push(items.length);
            return Promise.resolve({
              signerAddress: WALLET,
              nonce: nonce.toString(10),
              rawTx: Buffer.from(`evm-${nonce.toString(10)}`),
              txHash: `0x${randomBytes(32).toString('hex')}`,
              feeCap: 100n,
            });
          },
        }),
      broadcast: async () => {
        activeBroadcasts += 1;
        peakConcurrency = Math.max(peakConcurrency, activeBroadcasts);
        await new Promise((r) => setTimeout(r, 15));
        activeBroadcasts -= 1;
        return { kind: 'accepted' };
      },
      getTransactionStatus: ([tx]) =>
        Promise.resolve({
          kind: 'mined',
          outcome: { txHash: tx?.txHash ?? '', succeeded: true },
        }),
    };

    startSweeper(adapter);

    await eventually(
      () => {
        expect(logs).toContainEqual(
          expect.objectContaining({
            message: 'sweep_run_completed',
            batches: 4,
            completed_batches: 4,
            failed_batches: 0,
          }),
        );
      },
      { timeout: 15_000 },
    );

    expect(peakConcurrency).toBe(1);
    expect(batchSizes).toEqual([20, 20, 20, 5]);
    expect(submittedNonces).toEqual([0n, 1n, 2n, 3n]);
    const txs = await dataSource.getRepository(OperatorTxEntity).find();
    expect(txs).toHaveLength(4);
    expect(txs.every((t) => t.status === 'included')).toBe(true);
  });

  it('tries a failing batch 5 times, then goes on with the next one', async () => {
    const [poisoned] = await pay(6);
    if (poisoned === undefined) throw new Error('expected payment');
    let poisonedAttempts = 0;

    const adapter = instantAdapter({
      getAccountState: (_wallet, _caps, _count, balances) => {
        if (balances.some(({ digest }) => digest.equals(poisoned.digest))) {
          poisonedAttempts += 1;
          return Promise.reject(new Error('All RPC providers failed'));
        }
        return Promise.resolve({ spendableNative: 10n ** 18n });
      },
    });

    startSweeper(adapter, { batchSize: 2, maxBatchAttempts: 5, batchRetryDelayMs: 25 });

    await eventually(
      () => {
        expect(logs).toContainEqual(
          expect.objectContaining({
            message: 'sweep_run_completed',
            batches: 3,
            completed_batches: 2,
            failed_batches: 1,
          }),
        );
      },
      { timeout: 15_000 },
    );

    expect(poisonedAttempts).toBe(5);
    expect(logs).toContainEqual(expect.objectContaining({ message: 'sweep_batch_given_up' }));

    const txs = await dataSource.getRepository(OperatorTxEntity).find();
    expect(txs).toHaveLength(2);
    const poisonedBal = await dataSource
      .getRepository(UnsweptBalanceEntity)
      .findOneByOrFail({ digest: poisoned.digest, asset: USDC });
    expect(poisonedBal.nextAttemptAt?.getTime() ?? 0).toBeGreaterThan(Date.now() + 30_000);
  });

  it('sweeps Solana or Sui batches at the same time and never spends more than the wallet has', async () => {
    await pay(16);
    let activeBroadcasts = 0;
    let peakConcurrency = 0;
    const initialBalance = 1_000n;
    const settledCount = async (): Promise<bigint> => {
      const settled = await dataSource.getRepository(OperatorTxEntity).countBy({ status: 'included' });
      return BigInt(settled) * 100n;
    };

    const adapter: TxAdapter = {
      network: NETWORK,
      capabilities: {
        maxBatchSize: 1,
        workerConcurrency: 16,
        accountModel: 'expiry',
        supportsReplacement: false,
        supportsCancel: false,
        synchronousFinality: true,
      },
      getSignerAddress: () => Promise.resolve(WALLET),
      getAccountState: async (_wallet, inFlightFeeCaps) => ({
        spendableNative: initialBalance - (await settledCount()) - inFlightFeeCaps,
      }),
      simulate: (item) =>
        Promise.resolve({
          kind: 'ready',
          prepared: {
            item,
            onChainAmount: BigInt(WORTH),
            estimatedCostNative: 100n,
          },
        }),
      prepareTx: () =>
        Promise.resolve({
          feeCap: 100n,
          sign: () =>
            Promise.resolve({
              signerAddress: WALLET,
              nonce: null,
              rawTx: Buffer.from(`sol-${randomBytes(4).toString('hex')}`),
              txHash: `0x${randomBytes(32).toString('hex')}`,
              feeCap: 100n,
            }),
        }),
      broadcast: async (_raw, txHash) => {
        activeBroadcasts += 1;
        peakConcurrency = Math.max(peakConcurrency, activeBroadcasts);
        await new Promise((r) => setTimeout(r, 40));
        activeBroadcasts -= 1;
        return { kind: 'finalized', outcome: { txHash, succeeded: true } };
      },
      getTransactionStatus: ([tx]) =>
        Promise.resolve({ kind: 'mined', outcome: { txHash: tx?.txHash ?? '', succeeded: true } }),
    };

    startSweeper(adapter, { maxBatchAttempts: 2, batchRetryDelayMs: 20 });

    await eventually(
      () => {
        expect(logs).toContainEqual(
          expect.objectContaining({
            message: 'sweep_run_completed',
            batches: 16,
            completed_batches: 10,
            failed_batches: 6,
          }),
        );
      },
      { timeout: 15_000 },
    );

    expect(peakConcurrency).toBeGreaterThan(1);
    expect(initialBalance - (await settledCount())).toBe(0n);
    const txs = await dataSource.getRepository(OperatorTxEntity).find();
    expect(txs).toHaveLength(10);
  });

  it('merges the gas coins on Sui once, then runs the other sweeps at the same time', async () => {
    await pay(10);
    let coinsInWallet = 5_000n;
    let addressBalance = 0n;
    let coinSweepConcurrency = 0;
    let maxCoinSweepConcurrency = 0;
    let parallelPeak = 0;
    let activeParallel = 0;
    let consolidationInFlight: Promise<void> | null = null;
    let endConsolidation: (() => void) | null = null;

    type MockSuiCtx = { readonly spendableNative: bigint; readonly holdsConsolidation?: boolean };

    const adapter: TxAdapter<PreparedItem, MockSuiCtx> = {
      network: NETWORK,
      capabilities: {
        maxBatchSize: 1,
        workerConcurrency: 16,
        accountModel: 'expiry',
        supportsReplacement: false,
        supportsCancel: false,
        synchronousFinality: true,
      },
      getSignerAddress: () => Promise.resolve(WALLET),
      getAccountState: async (_wallet, inFlightFeeCaps, inFlightCount) => {
        while (consolidationInFlight !== null) {
          await consolidationInFlight;
        }
        if (coinsInWallet > addressBalance && inFlightCount === 0) {
          let release!: () => void;
          const promise = new Promise<void>((resolve) => {
            release = resolve;
          });
          consolidationInFlight = promise;
          endConsolidation = () => {
            if (consolidationInFlight === promise) {
              consolidationInFlight = null;
              endConsolidation = null;
            }
            release();
          };
          return {
            spendableNative: coinsInWallet,
            holdsConsolidation: true,
          };
        }
        return {
          spendableNative: addressBalance - inFlightFeeCaps,
        };
      },
      releaseAccountState: (ctx) => {
        if (ctx.holdsConsolidation) endConsolidation?.();
      },
      simulate: (item) =>
        Promise.resolve({
          kind: 'ready',
          prepared: {
            item,
            onChainAmount: BigInt(WORTH),
            estimatedCostNative: 100n,
          },
        }),
      prepareTx: (_items, ctx) =>
        Promise.resolve({
          feeCap: 100n,
          sign: () =>
            Promise.resolve({
              signerAddress: WALLET,
              nonce: null,
              rawTx: Buffer.from(ctx.holdsConsolidation ? 'coin-gas' : 'balance-gas'),
              txHash: `0x${randomBytes(32).toString('hex')}`,
              feeCap: 100n,
            }),
        }),
      broadcast: async (raw, txHash) => {
        const isCoin = raw.toString('utf8') === 'coin-gas';
        if (isCoin) {
          coinSweepConcurrency += 1;
          maxCoinSweepConcurrency = Math.max(maxCoinSweepConcurrency, coinSweepConcurrency);
          await new Promise((r) => setTimeout(r, 40));
          addressBalance += coinsInWallet - 100n;
          coinsInWallet = 0n;
          coinSweepConcurrency -= 1;
        } else {
          activeParallel += 1;
          parallelPeak = Math.max(parallelPeak, activeParallel);
          await new Promise((r) => setTimeout(r, 40));
          addressBalance -= 100n;
          activeParallel -= 1;
        }
        return { kind: 'finalized', outcome: { txHash, succeeded: true } };
      },
      getTransactionStatus: ([tx]) =>
        Promise.resolve({ kind: 'mined', outcome: { txHash: tx?.txHash ?? '', succeeded: true } }),
    };

    startSweeper(adapter, { maxBatchAttempts: 3, batchRetryDelayMs: 20 });

    await eventually(
      () => {
        expect(logs).toContainEqual(
          expect.objectContaining({
            message: 'sweep_run_completed',
            batches: 10,
            completed_batches: 10,
            failed_batches: 0,
          }),
        );
      },
      { timeout: 15_000 },
    );

    expect(maxCoinSweepConcurrency).toBe(1);
    expect(parallelPeak).toBeGreaterThan(1);
    expect(coinsInWallet).toBe(0n);
    expect(logs.filter((l) => l.message === 'sweep_batch_failed')).toHaveLength(0);
  });
});
