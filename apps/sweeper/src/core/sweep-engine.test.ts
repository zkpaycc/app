import { randomBytes } from 'node:crypto';
import { OperatorTxEntity, UnsweptBalanceEntity, createRedisClient, type PaymentEntity } from '@app/db';
import { createLogger } from '@app/domain';
import { SigningPolicyError } from '@app/signing';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NETWORK,
  USDC,
  arrivalAt,
  insertPayment,
  recordTransfers,
} from '../../../../test/payments.js';
import { REDIS_URL, openEmptyDatabase } from '../../../../test/stores.js';
import type {
  AccountState,
  AdapterCapabilities,
  BroadcastOutcome,
  CancelOutcome,
  PreparedItem,
  PreparedTx,
  ReplacementOutcome,
  SimulationOutcome,
  TransferItem,
  TxAdapter,
  TxStatus,
} from './adapter.js';
import { SweepEconomics } from './economics.js';
import { SweepEngine } from './sweep-engine.js';
import { SweepStore } from './sweep-store.js';

const WALLET = `0x${'11'.repeat(20)}`;
const WORTH = '2000000';

describe('SweepEngine', () => {
  let dataSource: DataSource;
  let redis: Redis;
  let store: SweepStore;
  let economics: SweepEconomics;
  let logs: { readonly level: string; readonly message: string; readonly [k: string]: unknown }[];
  let anchor: Buffer;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
    redis = createRedisClient(REDIS_URL);
  });

  beforeEach(async () => {
    await redis.flushdb();
    await dataSource.query('TRUNCATE payments, operator_txs CASCADE');
    logs = [];
    const logger = createLogger('test', {
      sink: (line) => logs.push(JSON.parse(line) as (typeof logs)[number]),
    });
    store = new SweepStore(dataSource, NETWORK, logger);
    economics = new SweepEconomics({
      network: NETWORK,
      registry: createRegistryClient(getSnapshot()),
      redis,
      margin: 1.5,
      logger,
    });
    const sample = await insertPayment(dataSource);
    anchor = sample.anchor;
    await dataSource.query('TRUNCATE payments CASCADE');
  });

  afterAll(async () => {
    await Promise.all([redis.quit(), dataSource.destroy()]);
  });

  async function pay(amount = WORTH): Promise<PaymentEntity> {
    const payment = await insertPayment(dataSource, { anchor });
    await recordTransfers(dataSource, payment, arrivalAt(payment, { amount }));
    return payment;
  }

  function makeAdapter(
    overrides: Partial<TxAdapter> & { capabilities?: Partial<AdapterCapabilities> } = {},
  ): TxAdapter {
    let nextNonce = 0n;
    const capabilities: AdapterCapabilities = {
      maxBatchSize: 20,
      workerConcurrency: 1,
      accountModel: 'nonce',
      supportsReplacement: true,
      supportsCancel: true,
      synchronousFinality: false,
      ...overrides.capabilities,
    };
    return {
      family: 'eip155',
      network: NETWORK,
      capabilities,
      getSignerAddress: vi.fn().mockResolvedValue(WALLET),
      getAccountState: vi.fn().mockResolvedValue({ spendableNative: 10n ** 18n } satisfies AccountState),
      simulate: vi.fn().mockImplementation(
        (item: TransferItem): Promise<SimulationOutcome> =>
          Promise.resolve({
            kind: 'ready',
            prepared: {
              item,
              onChainAmount: BigInt(WORTH),
              estimatedCostNative: 10n,
              maxFeeNative: 100n,
              batchWeight: 100_000n,
            },
          }),
      ),
      prepareTx: vi.fn().mockImplementation(
        (items: readonly PreparedItem[]): Promise<PreparedTx> => {
          const feeCap = items.reduce((sum, i) => sum + i.maxFeeNative, 0n);
          return Promise.resolve({
            feeCap,
            sign: () => {
              const nonce = capabilities.accountModel === 'nonce' ? (nextNonce++).toString(10) : null;
              return Promise.resolve({
                signerAddress: WALLET,
                nonce,
                rawTx: Buffer.from(`raw-${randomBytes(8).toString('hex')}`),
                txHash: `0x${randomBytes(32).toString('hex')}`,
                feeCap,
              });
            },
          });
        },
      ),
      broadcast: vi.fn().mockResolvedValue({ kind: 'accepted' } satisfies BroadcastOutcome),
      getTransactionStatus: vi.fn().mockResolvedValue({
        kind: 'pending',
        shouldResend: true,
      } satisfies TxStatus),
      buildReplacement: vi.fn().mockResolvedValue({ kind: 'keep_waiting' } satisfies ReplacementOutcome),
      buildCancel: vi.fn().mockImplementation(
        ([tx]: readonly OperatorTxEntity[]): Promise<CancelOutcome> =>
          Promise.resolve({
            kind: 'signed',
            tx: {
              signerAddress: WALLET,
              nonce: tx?.nonce ?? '0',
              rawTx: Buffer.from('cancel-raw'),
              txHash: `0x${randomBytes(32).toString('hex')}`,
              feeCap: 21n,
            },
          }),
      ),
      ...overrides,
    };
  }

  function makeEngine(adapter: TxAdapter, extra: Partial<ConstructorParameters<typeof SweepEngine>[0]> = {}) {
    const logger = createLogger('test', {
      sink: (line) => logs.push(JSON.parse(line) as (typeof logs)[number]),
    });
    return new SweepEngine({
      network: NETWORK,
      adapter,
      store,
      economics,
      anchors: [anchor],
      logger,
      batchSize: 20,
      ...extra,
    });
  }

  it('splits a batch in two when the network refuses it', async () => {
    const payments = await Promise.all(Array.from({ length: 4 }, () => pay()));
    const adapter = makeAdapter({
      broadcast: vi.fn().mockResolvedValue({
        kind: 'refused',
        reason: 'tx rejected by mempool policy',
        category: 'tx_rejected',
      }),
    });
    const engine = makeEngine(adapter);

    await engine.runPassOnce(() => true);

    const rows = await dataSource.getRepository(UnsweptBalanceEntity).find();
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.maxBatchSize === 2 && r.attempts === 0)).toBe(true);
    expect(logs).toContainEqual(expect.objectContaining({ message: 'sweep_bisected', next_batch_size: 2 }));

    const planned = await engine.planRun(() => true);
    expect(planned.batches.map((b) => b.length)).toEqual([2, 2]);
    expect(payments).toHaveLength(4);
  });

  it('raises the fee of a stuck transaction after 60 seconds and cancels it after 5 minutes', async () => {
    await pay();
    await pay();
    const buildReplacement = vi.fn().mockResolvedValue({ kind: 'keep_waiting' });
    const adapter = makeAdapter({ buildReplacement });
    const engine = makeEngine(adapter, {
      raiseFeeAfterMs: 30_000,
      staleBumpAfterMs: 60_000,
      cancelAfterMs: 300_000,
    });

    await engine.runPassOnce(() => true);
    const [tx] = await dataSource.getRepository(OperatorTxEntity).find();
    expect(tx?.status).toBe('broadcast');

    await dataSource.query(
      `UPDATE operator_txs SET broadcast_at = now() - interval '65 seconds', created_at = now() - interval '65 seconds'`,
    );
    await engine.runPassOnce(() => true);
    expect(buildReplacement).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ force: true, bumpStep: 0 }),
    );

    await dataSource.query(
      `UPDATE operator_txs SET broadcast_at = now() - interval '6 minutes', created_at = now() - interval '6 minutes'`,
    );
    await engine.runPassOnce(() => true);

    const allTxs = await dataSource.getRepository(OperatorTxEntity).find({ order: { createdAt: 'ASC' } });
    expect(allTxs.map((t) => t.purpose)).toEqual(['sweep', 'cancel']);
    const cancelTx = allTxs[1];
    if (cancelTx === undefined) throw new Error('expected cancel tx');

    const getTransactionStatus = vi.fn().mockResolvedValueOnce({
      kind: 'mined',
      outcome: { txHash: cancelTx.txHash, succeeded: true },
    });
    const engineAfterCancel = makeEngine({ ...adapter, getTransactionStatus }, {
      raiseFeeAfterMs: 30_000,
      staleBumpAfterMs: 60_000,
      cancelAfterMs: 300_000,
    });
    expect(await engineAfterCancel.reconcileWalletInFlight(WALLET, () => true)).toBe(false);

    const updated = await dataSource.getRepository(OperatorTxEntity).find({ order: { createdAt: 'ASC' } });
    expect(updated.map((t) => t.status)).toEqual(['replaced', 'included']);
    const balances = await dataSource.getRepository(UnsweptBalanceEntity).find();
    expect(balances.every((b) => b.operatorTxId === null && b.maxBatchSize === 1)).toBe(true);

    await engine.runPassOnce(() => true);
    const afterUnblock = await dataSource.getRepository(OperatorTxEntity).find({ order: { createdAt: 'ASC' } });
    expect(afterUnblock.map((t) => t.status)).toEqual(['replaced', 'included', 'broadcast']);
    expect(afterUnblock[2]?.digests).toHaveLength(1);
  });

  it('raises the offer more after a replacement was refused, instead of sending the same one again', async () => {
    await pay();
    const buildReplacement = vi.fn().mockImplementation(
      ([tx]: readonly OperatorTxEntity[]): Promise<ReplacementOutcome> =>
        Promise.resolve({
          kind: 'signed',
          tx: {
            signerAddress: WALLET,
            nonce: tx?.nonce ?? '0',
            rawTx: Buffer.from(`bump-${randomBytes(4).toString('hex')}`),
            txHash: `0x${randomBytes(32).toString('hex')}`,
            feeCap: 200n,
          },
        }),
    );
    const broadcast = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'accepted' })
      .mockResolvedValueOnce({
        kind: 'refused',
        reason: 'replacement transaction underpriced',
        category: 'replacement_underpriced',
      })
      .mockResolvedValue({ kind: 'accepted' });

    const adapter = makeAdapter({ buildReplacement, broadcast });
    const engine = makeEngine(adapter);

    await engine.runPassOnce(() => true);
    await dataSource.query(`UPDATE operator_txs SET broadcast_at = now() - interval '95 seconds'`);
    await engine.runPassOnce(() => true);
    expect(buildReplacement).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ bumpStep: 0 }),
    );

    await engine.runPassOnce(() => true);
    expect(buildReplacement).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ bumpStep: 1 }),
    );
  });

  it('sets aside the one balance that must not be signed, and sweeps the others', async () => {
    const bad = await pay();
    const good = await pay();
    const adapter = makeAdapter({
      capabilities: {
        maxBatchSize: 1,
        workerConcurrency: 8,
        accountModel: 'expiry',
        supportsReplacement: false,
        supportsCancel: false,
        synchronousFinality: true,
      },
      prepareTx: vi.fn().mockImplementation(([prepared]: readonly PreparedItem[]) =>
        Promise.resolve({
          feeCap: 100n,
          sign: () => {
            if (prepared?.item.digest.equals(bad.digest)) {
              return Promise.reject(new SigningPolicyError('payment_id_mismatch', 'bad id'));
            }
            return Promise.resolve({
              signerAddress: WALLET,
              nonce: null,
              rawTx: Buffer.from('ok'),
              txHash: `0x${randomBytes(32).toString('hex')}`,
              feeCap: 100n,
            });
          },
        }),
      ),
      broadcast: vi.fn().mockImplementation((_raw, txHash: string) =>
        Promise.resolve({ kind: 'finalized', outcome: { txHash, succeeded: true } }),
      ),
    });

    await makeEngine(adapter).runPassOnce(() => true);

    const badBal = await dataSource
      .getRepository(UnsweptBalanceEntity)
      .findOneByOrFail({ digest: bad.digest, asset: USDC });
    const goodBal = await dataSource
      .getRepository(UnsweptBalanceEntity)
      .findOneByOrFail({ digest: good.digest, asset: USDC });
    expect(badBal.nextAttemptAt).toBeNull();
    expect(badBal.attempts).toBeGreaterThanOrEqual(3);
    expect(goodBal.minedTxId).not.toBeNull();
  });

  it('skips a sweep that is too expensive and still pays for the cheaper ones', async () => {
    const expensive = await pay();
    const cheap = await pay();
    const adapter = makeAdapter({
      capabilities: {
        maxBatchSize: 1,
        workerConcurrency: 8,
        accountModel: 'expiry',
        supportsReplacement: false,
        supportsCancel: false,
        synchronousFinality: true,
      },
      getAccountState: vi.fn().mockResolvedValue({ spendableNative: 500n }),
      simulate: vi.fn().mockImplementation((item: TransferItem) =>
        Promise.resolve({
          kind: 'ready',
          prepared: {
            item,
            onChainAmount: BigInt(WORTH),
            estimatedCostNative: 10n,
            maxFeeNative: item.digest.equals(expensive.digest) ? 2_000n : 100n,
          },
        }),
      ),
      broadcast: vi.fn().mockImplementation((_raw, txHash: string) =>
        Promise.resolve({ kind: 'finalized', outcome: { txHash, succeeded: true } }),
      ),
    });

    await expect(makeEngine(adapter).runPassOnce(() => true)).resolves.toBeUndefined();

    const txs = await dataSource.getRepository(OperatorTxEntity).find();
    expect(txs).toHaveLength(1);
    expect(txs[0]?.digests[0]?.equals(cheap.digest)).toBe(true);
    expect(logs).toContainEqual(expect.objectContaining({ message: 'sweeper_wallet_low' }));
  });

  it('retries an expired Solana transaction at once the first time, and later each time after that', async () => {
    const payment = await pay();
    const adapter = makeAdapter({
      capabilities: {
        maxBatchSize: 1,
        workerConcurrency: 8,
        accountModel: 'expiry',
        supportsReplacement: false,
        supportsCancel: false,
        synchronousFinality: false,
      },
      getTransactionStatus: vi.fn().mockResolvedValue({
        kind: 'expired',
        reason: 'No block took the transaction in time',
        isLifetimeExpiry: true,
      }),
    });
    const engine = makeEngine(adapter);

    await engine.runPassOnce(() => true);
    await engine.reconcileWalletInFlight(WALLET, () => true);
    let bal = await dataSource
      .getRepository(UnsweptBalanceEntity)
      .findOneByOrFail({ digest: payment.digest, asset: USDC });
    expect(bal.lastError).toBe('No block took the transaction in time');
    expect(bal.nextAttemptAt?.getTime() ?? Infinity).toBeLessThanOrEqual(Date.now() + 1_000);

    await engine.runPassOnce(() => true);
    await engine.reconcileWalletInFlight(WALLET, () => true);
    bal = await dataSource
      .getRepository(UnsweptBalanceEntity)
      .findOneByOrFail({ digest: payment.digest, asset: USDC });
    expect(bal.nextAttemptAt?.getTime() ?? 0).toBeGreaterThan(Date.now() + 30_000);
  });

  it('stops watching a transaction that stays pending', async () => {
    const payment = await pay();
    const adapter = makeAdapter({
      broadcast: vi.fn().mockResolvedValue({ kind: 'accepted' }),
      getTransactionStatus: vi.fn().mockResolvedValue({ kind: 'pending', shouldResend: false }),
    });
    const engine = makeEngine(adapter, { inFlightPollMs: 15, watchTimeoutMs: 60 });

    const result = await engine.executeBatch([{ digest: payment.digest, asset: USDC }], () => true, {
      followToTerminal: true,
    });

    expect(result.status).toBe('pending');
    expect(logs).toContainEqual(expect.objectContaining({ message: 'sweep_watch_timeout_reached' }));
  });

  it('keeps waiting when the nonce is ahead, and waits before it tries a refused transaction again', async () => {
    const p1 = await pay();
    const p2 = await pay();
    const adapter = makeAdapter({
      broadcast: vi
        .fn()
        .mockResolvedValueOnce({
          kind: 'refused',
          reason: 'nonce too high',
          category: 'nonce_ahead',
        })
        .mockResolvedValueOnce({
          kind: 'refused',
          reason: 'invalid transaction v, r, s',
          category: 'permanent',
        }),
    });
    const engine = makeEngine(adapter);

    const ahead = await engine.executeBatch(
      [
        { digest: p1.digest, asset: USDC },
        { digest: p2.digest, asset: USDC },
      ],
      () => true,
    );
    expect(ahead.status).toBe('pending');
    const rowsAfterAhead = await dataSource.getRepository(UnsweptBalanceEntity).find();
    expect(rowsAfterAhead.every((r) => r.maxBatchSize === null)).toBe(true);

    await dataSource.query('UPDATE unswept_balances SET operator_tx_id = NULL');
    await dataSource.query('DELETE FROM operator_txs');

    const permanent = await engine.executeBatch([{ digest: p1.digest, asset: USDC }], () => true);
    expect(permanent.status).toBe('quarantined');
    const p1Bal = await dataSource
      .getRepository(UnsweptBalanceEntity)
      .findOneByOrFail({ digest: p1.digest, asset: USDC });
    expect(p1Bal.nextAttemptAt?.getTime() ?? 0).toBeGreaterThan(Date.now() + 30_000);
  });

  it('groups due items across batch boundaries using adapter.batchGroupKey and executes a single item immediately', async () => {
    const destA = Buffer.alloc(20, 0xaa);
    const destB = Buffer.alloc(20, 0xbb);
    const p1 = await insertPayment(dataSource, { anchor, destination: destB });
    await recordTransfers(dataSource, p1, arrivalAt(p1, { amount: WORTH }));
    const p2 = await insertPayment(dataSource, { anchor, destination: destA });
    await recordTransfers(dataSource, p2, arrivalAt(p2, { amount: WORTH }));
    const p3 = await insertPayment(dataSource, { anchor, destination: destB });
    await recordTransfers(dataSource, p3, arrivalAt(p3, { amount: WORTH }));

    const adapter = makeAdapter({
      batchGroupKey: (item) => [item.asset, item.destination.toString('hex')],
    });
    const engine = makeEngine(adapter, { batchSize: 2 });

    const planned = await engine.planRun(() => true);
    expect(planned.batches).toEqual([
      [
        { digest: p1.digest, asset: USDC },
        { digest: p3.digest, asset: USDC },
      ],
      [{ digest: p2.digest, asset: USDC }],
    ]);

    // Single due item executes immediately without waiting for batch to fill.
    await dataSource.query('TRUNCATE payments, operator_txs CASCADE');
    const solo = await pay();
    const singlePlan = await engine.planRun(() => true);
    expect(singlePlan.batches).toEqual([[{ digest: solo.digest, asset: USDC }]]);
    await engine.runPassOnce(() => true);
    expect(await dataSource.getRepository(OperatorTxEntity).find()).toHaveLength(1);
  });

  it('uses prepareTx.feeCap rather than summing solo maxFeeNative when checking spendable funds', async () => {
    await pay();
    await pay();
    const adapter = makeAdapter({
      capabilities: {
        maxBatchSize: 20,
        workerConcurrency: 16,
        accountModel: 'expiry',
        supportsReplacement: false,
        supportsCancel: false,
        synchronousFinality: true,
      },
      getAccountState: vi.fn().mockResolvedValue({ spendableNative: 150n }),
      prepareTx: vi.fn().mockImplementation((items: readonly PreparedItem[]) =>
        Promise.resolve({
          feeCap: 120n,
          sign: () =>
            Promise.resolve({
              signerAddress: WALLET,
              nonce: null,
              rawTx: Buffer.from(`batched-${String(items.length)}`),
              txHash: `0x${randomBytes(32).toString('hex')}`,
              feeCap: 120n,
            }),
        }),
      ),
      broadcast: vi.fn().mockImplementation((_raw, txHash: string) =>
        Promise.resolve({ kind: 'finalized', outcome: { txHash, succeeded: true } }),
      ),
    });

    await makeEngine(adapter, { batchSize: 20 }).runPassOnce(() => true);

    const txs = await dataSource.getRepository(OperatorTxEntity).find();
    expect(txs).toHaveLength(1);
    expect(txs[0]?.feeCap).toBe('120');
  });
});
