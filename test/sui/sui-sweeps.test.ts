import { randomBytes } from 'node:crypto';
import { RpcProviderPool, type ProviderEntry } from '@app/chain';
import {
  OperatorTxEntity,
  UnsweptBalanceEntity,
  createRedisClient,
  type PaymentEntity,
} from '@app/db';
import { createLogger } from '@app/domain';
import { Transaction } from '@mysten/sui/transactions';
import { LocalKms, SigningService, suiSigningDriver } from '@app/signing';
import {
  DualSourcePriceReader,
  createNetworkSweeper,
  createSweepEngine,
  type CreateSweepEngineOptions,
  type CreateSweeperOptions,
  type NetworkSweeper,
  type SweepEngine,
} from '@app/sweeper';
import { decodeId, encodeId } from '@zkpay/core';
import { createRegistryClient } from '@zkpay/registry';
import { anchorFromRegistry } from '@zkpay/sdk/mint';
import { SUI_NATIVE_COIN_TYPE, formatSuiAddress } from '@zkpay/chains/sui';
import { createSuiGrpcReader } from '@zkpay/chains/sui/grpc';
import { buildSweep, type SuiUnsignedSweepPayload } from '@zkpay/chains/sui/sweep';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { toHex } from 'viem';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../eventually.js';
import { arrivalAt, insertPayment, mintPayment, recordTransfers, sweepOf } from '../payments.js';
import { providerAt } from '../provider-at.js';
import { REDIS_URL, openEmptyDatabase } from '../stores.js';
import { runSweepPass } from '../sweep-pass.js';
import { NETWORK, SuiNetwork, type Money } from './sui-network.js';
import {
  SuiProxy,
  answeringHttp,
  failing,
  failingFirst,
  interrupting,
  losingAnswers,
  refusing,
  rewriting,
} from './sui-proxy.js';
import { TestCoin } from './test-coin.js';

const ONE_SUI = 1_000_000_000n;
const HOUR_MS = 60 * 60 * 1_000;

type Paid = Omit<Money, 'to'>;

const randomAddress = (): string => formatSuiAddress(randomBytes(32));

describe('SuiSweepExecutor', () => {
  let dataSource: DataSource;
  let redis: Redis;
  let sui: SuiNetwork;
  let proxy: SuiProxy;
  let defaultSigning: SigningService | undefined;
  let defaultWallet = '';
  let defaultWalletSui: SuiNetwork | undefined;
  let signing: SigningService;
  let wallet: string;
  let engine: SweepEngine;
  let logs: { readonly message: string; readonly level: string }[];

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
    redis = createRedisClient(REDIS_URL);
  });

  beforeEach(async () => {
    await redis.flushdb();
    await dataSource.query('TRUNCATE payments, operator_txs CASCADE');
    logs = [];
    proxy = await SuiProxy.start(sui.url);
    if (defaultWalletSui !== sui || defaultSigning === undefined) {
      await useWallet({ balance: 50n * ONE_SUI });
      defaultSigning = signing;
      defaultWallet = wallet;
      defaultWalletSui = sui;
    } else {
      signing = defaultSigning;
      wallet = defaultWallet;
      engine = createEngine();
    }
  });

  afterEach(() => {
    proxy.stop();
  });

  afterAll(async () => {
    await Promise.all([redis.quit(), dataSource.destroy()]);
  });

  async function useWallet(money: Paid): Promise<void> {
    signing = new SigningService({
      kms: new LocalKms({
        secp256k1Keys: { ours: toHex(randomBytes(32)) },
        nodeEnv: 'test',
      }),
      registry: createRegistryClient(sui.snapshot),
      familyKeyIds: { sui: 'ours' },
    });
    wallet = await signing.getAddress(suiSigningDriver);
    await sui.pay({ to: wallet, ...money });
    engine = createEngine();
  }

  const poolOf = (...providers: ProviderEntry[]): RpcProviderPool =>
    new RpcProviderPool({ network: NETWORK, providers });

  const engineOptions = (): CreateSweepEngineOptions => ({
    network: NETWORK,
    dataSource,
    redis,
    registry: createRegistryClient(sui.snapshot),
    pool: poolOf(providerAt(proxy.url)),
    signing,
    margin: 1.5,
    logger: createLogger('test', {
      sink: (line) => logs.push(JSON.parse(line) as (typeof logs)[number]),
    }),
  });

  const createEngine = (change: Partial<CreateSweepEngineOptions> = {}): SweepEngine =>
    createSweepEngine({ ...engineOptions(), watchTimeoutMs: 0, ...change });

  const createSweeper = (change: Partial<CreateSweeperOptions> = {}): NetworkSweeper =>
    createNetworkSweeper({ ...engineOptions(), leaseHolder: 'ours', pollMs: 60_000, ...change });

  async function issueCoin(): Promise<TestCoin> {
    const coin = await TestCoin.issueOn(sui);
    engine = createEngine();
    return coin;
  }

  async function register({ coin, ...money }: Paid) {
    const asset = coin?.asset ?? sui.nativeCoin;
    const minted = await mintPayment(asset, randomAddress(), sui.snapshot);
    const payment = await insertPayment(dataSource, minted);
    return { payment, money: { to: payment.depositAddress, coin, ...money } };
  }

  async function pay<const Payments extends readonly Paid[]>(
    ...payments: Payments
  ): Promise<{ -readonly [Index in keyof Payments]: PaymentEntity }> {
    const registered = await Promise.all(payments.map(register));
    await sui.pay(...registered.map(({ money }) => money));
    for (const { payment, money } of registered) {
      const { coins = [], balance = 0n } = money;
      const amount = String(coins.reduce((sum, value) => sum + value, balance));
      await recordTransfers(dataSource, payment, arrivalAt(payment, { amount }));
    }
    return registered.map(({ payment }) => payment) as {
      -readonly [Index in keyof Payments]: PaymentEntity;
    };
  }

  async function runPass(): Promise<void> {
    await runSweepPass(engine);
    const mined = (await listTransactions()).filter(({ status }) =>
      ['included', 'reverted'].includes(status),
    );
    await Promise.all(mined.map(({ txHash }) => sui.waitFor(txHash)));
  }

  async function skipWaiting(): Promise<void> {
    await dataSource.query('UPDATE unswept_balances SET next_attempt_at = now()');
  }

  async function sweepAsStranger({ idBytes }: PaymentEntity): Promise<void> {
    const { id: caip19, decimals } = sui.nativeCoin;
    const decoded = decodeId(encodeId(idBytes));
    const { payload } = await buildSweep(
      decoded,
      anchorFromRegistry(sui.snapshot, 'sui', 1, NETWORK, undefined, decoded.fields.anchor),
      [{ caip19, decimals, raw: null }],
      {
        sender: sui.bank.toSuiAddress(),
        reader: createSuiGrpcReader(sui.url),
      },
    );
    await sui.run((payload as SuiUnsignedSweepPayload).transaction);
  }

  /** Costs a stranger only gas, because the contract gives the coin back, with a new version. */
  async function moveDustOf(payment: PaymentEntity): Promise<void> {
    const coins = await createSuiGrpcReader(sui.url).listCoins(
      payment.depositAddress,
      SUI_NATIVE_COIN_TYPE,
    );
    const dust = coins.find(({ balance }) => balance === 1n);
    const { packageId } = sui.deployment;
    if (dust === undefined || packageId === undefined) throw new Error('There is no dust to move');
    const { coinObjectId: objectId, version, digest } = dust;
    const tx = new Transaction();
    tx.moveCall({
      target: `${packageId}::deposit::sweep_coins`,
      typeArguments: [SUI_NATIVE_COIN_TYPE],
      arguments: [
        tx.object(formatSuiAddress(payment.anchor)),
        tx.makeMoveVec({
          type: `0x2::transfer::Receiving<0x2::coin::Coin<${SUI_NATIVE_COIN_TYPE}>>`,
          elements: [tx.receivingRef({ objectId, version, digest })],
        }),
        tx.pure.address(destinationOf(payment)),
        tx.pure.vector('u8', [...payment.digest]),
      ],
    });
    await sui.run(tx);
  }

  const destinationOf = ({ destination }: PaymentEntity): string => formatSuiAddress(destination);

  const readReceived = async (payment: PaymentEntity, coin?: TestCoin): Promise<bigint> =>
    (await sui.readBalance(destinationOf(payment), coin?.type)).inCoins;

  const listTransactions = (): Promise<OperatorTxEntity[]> =>
    dataSource.getRepository(OperatorTxEntity).find({ order: { createdAt: 'ASC' } });

  const listStatuses = async (): Promise<string[]> =>
    (await listTransactions()).map(({ status }) => status);

  const readBalance = ({ digest }: PaymentEntity): Promise<UnsweptBalanceEntity> =>
    dataSource.getRepository(UnsweptBalanceEntity).findOneByOrFail({ digest });

  const expectPostponed = async (payment: PaymentEntity): Promise<void> => {
    const { attempts, lastError, nextAttemptAt } = await readBalance(payment);
    expect({ attempts, lastError }).toEqual({ attempts: 0, lastError: null });
    expect(nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());
  };

  describe('on a network that answers', () => {
    const resources = new AsyncDisposableStack();
    let coin: TestCoin;

    beforeAll(async () => {
      sui = await SuiNetwork.connectOrStart(resources);
      coin = await TestCoin.issueOn(sui);
    });

    afterAll(() => resources.disposeAsync());

    describe('sends the merchant what was paid', () => {
      it('batches coin objects, address balance, and both into one PTB', async () => {
        const payments = await pay(
          { coins: [ONE_SUI, 2n * ONE_SUI] },
          { balance: ONE_SUI },
          { coins: [ONE_SUI], balance: ONE_SUI },
        );

        await runPass();

        expect(await Promise.all(payments.map((payment) => readReceived(payment)))).toEqual([
          2_985_000_000n,
          995_000_000n,
          1_990_000_000n,
        ]);
        const transactions = await listTransactions();
        expect(transactions.map(({ status }) => status)).toEqual(['included']);
        expect(transactions[0]?.digests).toHaveLength(3);
        expect(transactions[0]?.digests).toEqual(
          expect.arrayContaining(payments.map(({ digest }) => digest)),
        );
      });

      it('in a coin of somebody else', async () => {
        const [payment] = await pay({ coin, coins: [2_000_000n], balance: 1_000_001n });

        await runPass();

        expect(await readReceived(payment, coin)).toBe(2_985_000n);
      });

      it('while the issuer of the coin blocks whoever collects the fees', async () => {
        const blocked = await issueCoin();
        const [payment] = await pay({ coin: blocked, coins: [2_000_000n], balance: 1_000_000n });
        await blocked.freeze(sui.bank.toSuiAddress());

        await runPass();

        expect(await readReceived(payment, blocked)).toBe(2_985_000n);
      });

      it('from 600 coin objects in two transactions, the largest first', async () => {
        const [payment] = await pay({
          coins: Array.from({ length: 600 }, (_, index) => (index < 100 ? 7_000_000n : 8_000_000n)),
        });

        await runPass();
        expect(await sui.countCoins(payment.depositAddress)).toBe(100);
        expect(await readReceived(payment)).toBe(3_980_000_000n);
        await skipWaiting();
        await runPass();

        expect(await sui.countCoins(payment.depositAddress)).toBe(0);
        expect(await readReceived(payment)).toBe(4_676_500_000n);
        expect(await listStatuses()).toEqual(['included', 'included']);
      });

      it('once more when the same is paid again', async () => {
        const [payment] = await pay({ balance: ONE_SUI });
        await runPass();
        await sui.pay({ to: payment.depositAddress, balance: ONE_SUI });
        await skipWaiting();

        await runPass();

        expect(await readReceived(payment)).toBe(1_990_000_000n);
        expect(new Set((await listTransactions()).map(({ txHash }) => txHash)).size).toBe(2);
      });

      it('sweeps only the normal coin and leaves a party coin untouched', async () => {
        const [payment] = await pay({ coins: [ONE_SUI], partyCoins: [2n * ONE_SUI] });

        await runPass();

        expect(await listStatuses()).toEqual(['included']);
        expect(await readReceived(payment)).toBe(995_000_000n);
        expect((await sui.readBalance(payment.depositAddress)).inCoins).toBe(2n * ONE_SUI);
      });

      it('goes on sweeping while the bot wallet holds a party coin worth more than its address balance', async () => {
        await useWallet({ balance: ONE_SUI, partyCoins: [2n * ONE_SUI] });
        const [payment] = await pay({ coins: [ONE_SUI] });

        await runPass();

        expect(await listStatuses()).toEqual(['included']);
        expect(await readReceived(payment)).toBe(995_000_000n);
        expect((await sui.readBalance(wallet)).inCoins).toBe(2n * ONE_SUI);
      });

      it('without the dust that a stranger moves, and without counting a failed try', async () => {
        const [payment] = await pay({ coins: [ONE_SUI, 1n] });
        proxy.handle = interrupting('ExecuteTransaction', () => moveDustOf(payment));

        await runPass();

        expect(await listStatuses()).toEqual(['reverted']);
        expect(await readBalance(payment)).toMatchObject({
          attempts: 0,
          lastError: 'The money changed before the sweep ran',
        });

        proxy.recover();
        await runPass();

        expect(await listStatuses()).toEqual(['reverted', 'included']);
        expect(await readReceived(payment)).toBe(995_000_000n);
        expect((await sui.readBalance(payment.depositAddress)).inCoins).toBe(1n);
      });

      it('from several coins, also after a stranger spoiled the batch', async () => {
        const coins = [ONE_SUI / 2n, ONE_SUI / 4n, ONE_SUI / 4n];
        const small = ONE_SUI / 200n;
        const [spoiled, other] = await pay({ coins: [...coins, 1n] }, { coins: [...coins, small] });
        proxy.handle = interrupting('ExecuteTransaction', () => moveDustOf(spoiled));
        await runPass();
        expect(await listStatuses()).toEqual(['reverted']);

        proxy.recover();
        await runPass();

        expect(await readReceived(spoiled)).toBe(995_000_000n);
        expect(await readReceived(other)).toBe(995_000_000n);
        expect((await sui.readBalance(other.depositAddress)).inCoins).toBe(small);
      });

      it('and later what stayed behind that way, when it is worth a sweep', async () => {
        const [payment] = await pay({ coins: [100n * ONE_SUI, ONE_SUI, 1n] });
        proxy.handle = interrupting('ExecuteTransaction', () => moveDustOf(payment));
        await runPass();
        proxy.recover();
        await runPass();
        expect(await readReceived(payment)).toBe(99_500_000_000n);
        const swept = { amount: '99500000000', feeAmount: '500000000' };
        await recordTransfers(dataSource, payment, sweepOf(payment, swept));

        await runPass();

        expect((await sui.readBalance(payment.depositAddress)).inCoins).toBe(0n);
        expect(await listStatuses()).toEqual(['reverted', 'included', 'included']);
      });
    });

    describe('pays for the gas', () => {
      it('no more than it booked for it', async () => {
        await useWallet({ balance: ONE_SUI });
        await pay({ coins: [ONE_SUI] }, { coins: [ONE_SUI], balance: ONE_SUI });

        await runPass();

        const booked = (await listTransactions()).map(({ feeCap }) => BigInt(feeCap));
        const { inBalance } = await sui.readBalance(wallet);
        expect(ONE_SUI - inBalance).toBeGreaterThan(0n);
        expect(ONE_SUI - inBalance).toBeLessThanOrEqual(booked.reduce((sum, cap) => sum + cap));
      });

      it('with coins when the wallet has nothing else, and moves them into its balance', async () => {
        await useWallet({ coins: [3n * ONE_SUI, ONE_SUI] });
        const payments = await pay(
          { coins: [ONE_SUI] },
          { coins: [ONE_SUI] },
          { coins: [ONE_SUI] },
        );

        await runPass();

        expect(await listStatuses()).toEqual(['included']);
        const { inCoins, inBalance } = await sui.readBalance(wallet);
        expect(inCoins).toBe(0n);
        expect(inBalance).toBeGreaterThan(3n * ONE_SUI);
        expect(await Promise.all(payments.map((payment) => readReceived(payment)))).toEqual(
          payments.map(() => 995_000_000n),
        );
      });

      it.each([
        ['nothing', {}],
        ['too little in its balance', { balance: 40_000_000n }],
        ['too little in coins', { coins: [20_000_000n, 20_000_000n] }],
      ])('and blames no payment when the wallet holds %s', async (_, money) => {
        await useWallet(money);
        const [payment] = await pay({ coins: [ONE_SUI] });

        await expect(runPass()).rejects.toThrow(`${wallet} cannot pay for the next sweep`);

        expect(await readBalance(payment)).toMatchObject({ attempts: 0, lastError: null });
        expect(await listTransactions()).toEqual([]);
      });

      it('of as many sweeps as the wallet can pay for', async () => {
        await useWallet({ balance: 110_000_000n });
        engine = createEngine({ batchSize: 1 });
        await pay(...Array.from({ length: 30 }, () => ({ coins: [ONE_SUI] })));

        await expect(runPass()).rejects.toThrow(`${wallet} cannot pay for the next sweep`);

        const statuses = await listStatuses();
        expect(statuses.length).toBeGreaterThan(5);
        expect(statuses.length).toBeLessThan(30);
        expect(new Set(statuses)).toEqual(new Set(['included']));
      });
    });

    describe('leaves the money for what is under way', () => {
      it.each([
        ['balance', { balance: 100_000_000n }],
        ['coins', { coins: [ONE_SUI] }],
      ])('when the wallet pays with its %s', async (_, money) => {
        await useWallet(money);
        proxy.handle = failing('ExecuteTransaction');
        await pay({ coins: [ONE_SUI] });
        await runPass();
        const [next] = await pay({ coins: [ONE_SUI] });

        await expect(runPass()).rejects.toThrow(`${wallet} cannot pay for the next sweep`);

        expect(await readBalance(next)).toMatchObject({ attempts: 0, lastError: null });
        expect(await listStatuses()).toEqual(['signed']);
      });
    });

    describe('counts a try against the payment', () => {
      it.each([
        ['merchant', destinationOf],
        ['deposit', ({ depositAddress }: PaymentEntity) => depositAddress],
      ])('whose %s the issuer froze, and against no other', async (_, addressOf) => {
        const [frozen, good] = await pay(
          { coin, coins: [2_000_000n], balance: 2_000_000n },
          { coin, coins: [2_000_000n] },
        );
        await coin.freeze(addressOf(frozen));

        await runPass();

        expect(await readBalance(frozen)).toMatchObject({
          attempts: 1,
          lastError: expect.stringContaining('The sweep would fail: ') as string,
        });
        expect(await readReceived(good, coin)).toBe(1_990_000n);
        expect(await listStatuses()).toEqual(['included']);
      });

      it.each([
        ['as it is', 'CoinTypeGlobalPause', 'CoinTypeGlobalPause'],
        ['without a control character', 'CoinType\0lobalPause', 'CoinType lobalPause'],
      ])('whose coin the issuer paused, and keeps the error %s', async (_, sent, kept) => {
        const paused = await issueCoin();
        const [payment] = await pay({ coin: paused, coins: [2_000_000n] });
        await paused.pause();
        proxy.handle = rewriting('SimulateTransaction', 'CoinTypeGlobalPause', sent);

        await runPass();

        expect(await readBalance(payment)).toMatchObject({
          attempts: 1,
          lastError: expect.stringContaining(kept) as string,
        });
      });
    });

    describe('looks again later', () => {
      it('when somebody else sweeps before the simulation, without counting a failed try', async () => {
        const [payment] = await pay({ coins: [ONE_SUI] });
        proxy.handle = interrupting('SimulateTransaction', () => sweepAsStranger(payment));

        await runPass();

        expect(await listStatuses()).toEqual([]);
        expect(await readReceived(payment)).toBe(995_000_000n);
        await expectPostponed(payment);
      });

      it('when somebody else sweeps after the simulation, without counting a failed try', async () => {
        const [payment] = await pay({ coins: [ONE_SUI] });
        proxy.handle = interrupting('ExecuteTransaction', () => sweepAsStranger(payment));

        await runPass();

        expect(await listStatuses()).toEqual(['reverted']);
        expect(await readReceived(payment)).toBe(995_000_000n);
        expect(await readBalance(payment)).toMatchObject({
          attempts: 0,
          lastError: 'The money changed before the sweep ran',
        });
      });

      it('when the money is gone already', async () => {
        const [payment] = await pay({ coins: [ONE_SUI], balance: ONE_SUI });
        await sweepAsStranger(payment);

        await runPass();

        await expectPostponed(payment);
        expect(await listTransactions()).toEqual([]);
      });

      it('when the fee does not cover the gas', async () => {
        const source = (symbol: string) =>
          Promise.resolve({ priceUsd: symbol === 'SUI' ? 1_000 : 1, observedAtMs: Date.now() });
        const prices = new DualSourcePriceReader({ primary: source, secondary: source });
        engine = createEngine({ prices });
        const [small, large] = await pay(
          { coin, coins: [5_000_000n] },
          { coin, coins: [5_000_000_000n] },
        );

        await runPass();

        await expectPostponed(small);
        expect(await readReceived(small, coin)).toBe(0n);
        expect(await readReceived(large, coin)).toBe(4_975_000_000n);
      });

      it.each([
        'INVALID_ARGUMENT',
        'NOT_FOUND',
      ] as const)('when the nodes refuse the simulation with %s, and says so', async (status) => {
        const [payment] = await pay({ coins: [ONE_SUI] });
        proxy.handle = refusing('SimulateTransaction', status);

        await runPass();

        await expectPostponed(payment);
        expect(await listTransactions()).toEqual([]);
        expect(logs).toMatchObject([
          {
            level: 'warn',
            message: 'sweep_not_simulated',
            digest: payment.digest.toString('hex'),
            error: { message: expect.stringContaining('unknown object') as string },
          },
        ]);
      });

      it.each([
        ['ListOwnedObjects', 1],
        ['SimulateTransaction', 20],
      ])('when no node answers %s for %i of them, and goes on', async (method, count) => {
        const paid = Array.from({ length: count + 1 }, () => ({ coins: [ONE_SUI] }));
        const payments = await pay(...paid);
        proxy.handle = failingFirst(count, method);

        await runPass();

        const received = await Promise.all(payments.map((payment) => readReceived(payment)));
        expect(received.filter((amount) => amount > 0n)).toEqual([995_000_000n]);
        await Promise.all(payments.filter((_, index) => received[index] === 0n).map(expectPostponed));
      });

      it('when the nodes refuse the transaction, and says why', async () => {
        const [payment] = await pay({ coins: [ONE_SUI] });
        proxy.handle = refusing('ExecuteTransaction');

        await runPass();

        expect(await listStatuses()).toEqual(['expired']);
        expect(await readBalance(payment)).toMatchObject({
          attempts: 0,
          lastError: 'node: unknown object',
        });
      });

      it('when the nodes refuse the transaction, and goes on with the others', async () => {
        const paused = await issueCoin();
        engine = createEngine({ batchSize: 1 });
        const [refused, good] = await pay(
          { coin: paused, coins: [2_000_000n] },
          { coins: [ONE_SUI] },
        );
        await dataSource.query(
          `UPDATE unswept_balances SET waiting_since = now() - interval '1 hour'`,
        );
        proxy.handle = interrupting('ExecuteTransaction', () => paused.pause());

        await runPass();

        expect((await listStatuses()).toSorted()).toEqual(['expired', 'included']);
        expect(await readReceived(good)).toBe(995_000_000n);
        const { attempts, nextAttemptAt } = await readBalance(refused);
        expect(attempts).toBe(0);
        expect(nextAttemptAt?.getTime()).toBeGreaterThan(Date.now() + HOUR_MS / 2);
      });
    });

    describe('follows a transaction', () => {
      it('that a crash kept from being sent', async () => {
        const [payment] = await pay({ coins: [ONE_SUI] });
        proxy.handle = failing('ExecuteTransaction');
        await runPass();
        expect(await listStatuses()).toEqual(['signed']);
        proxy.recover();
        engine = createEngine();

        await runPass();

        expect(await listStatuses()).toEqual(['included']);
        expect(await readReceived(payment)).toBe(995_000_000n);
      });

      it('whose answer got lost, without a second sweep', async () => {
        const [payment] = await pay({ balance: ONE_SUI });
        proxy.handle = losingAnswers('ExecuteTransaction');
        await runPass();
        expect(await listStatuses()).toEqual(['signed']);
        proxy.recover();

        await runPass();

        expect(await listStatuses()).toEqual(['included']);
        expect(await readReceived(payment)).toBe(995_000_000n);
        expect(await readBalance(payment)).toMatchObject({ lastError: null, operatorTxId: null });
      });
    });

    describe('blames no payment', () => {
      it('for nodes that cannot answer read RPC methods', async () => {
        const [payment] = await pay({ coins: [ONE_SUI] });

        for (const method of ['GetBalance', 'GetEpoch', 'GetServiceInfo', 'BatchGetObjects']) {
          await redis.flushdb();
          engine = createEngine();
          proxy.handle = failing(method);
          await expect(runPass(), method).rejects.toThrow('All RPC providers failed');
          expect(await readBalance(payment), method).toMatchObject({ attempts: 0, lastError: null });
          expect(await listTransactions(), method).toEqual([]);
        }
      });

      it('for a gateway that answers HTTP errors on broadcast', async () => {
        const [payment] = await pay({ coins: [ONE_SUI] });

        for (const status of [400, 404, 429, 502]) {
          await redis.flushdb();
          engine = createEngine();
          proxy.handle = answeringHttp('ExecuteTransaction', status);
          await runPass();
          expect(await listStatuses(), String(status)).toEqual(['signed']);
          await dataSource.query(
            'UPDATE unswept_balances SET operator_tx_id = NULL, next_attempt_at = now(), attempts = 0 WHERE digest = $1',
            [payment.digest],
          );
          await dataSource.query('DELETE FROM operator_txs');
        }
      });
    });

    describe('with several nodes', () => {
      let other: SuiProxy;

      beforeEach(async () => {
        other = await SuiProxy.start(sui.url);
        const pool = poolOf(providerAt(proxy.url), providerAt(other.url, { name: 'other' }));
        engine = createEngine({ pool });
      });

      afterEach(() => {
        other.stop();
      });

      const listCalls = ({ calls }: SuiProxy, name: string) =>
        calls.filter(({ method }) => method === name);

      it('sends a transaction to all of them, with the key of each', async () => {
        const pool = poolOf(
          providerAt('http://127.0.0.1:9', { name: 'graph', transport: 'graphql' }),
          providerAt(proxy.url, { headers: { authorization: 'Bearer secret' } }),
          providerAt(other.url, { name: 'other' }),
        );
        engine = createEngine({ pool });
        const [payment] = await pay({ coins: [ONE_SUI] });

        await runPass();

        const keys = [proxy, other].map((node) =>
          listCalls(node, 'ExecuteTransaction').map(({ headers }) => headers.authorization),
        );
        expect(keys).toEqual([['Bearer secret'], [undefined]]);
        expect(await readReceived(payment)).toBe(995_000_000n);
      });

      it('believes no single one that refuses a simulation', async () => {
        proxy.handle = refusing('SimulateTransaction');
        const [payment] = await pay({ coins: [ONE_SUI] });

        await runPass();

        expect(await readReceived(payment)).toBe(995_000_000n);
      });

      it('leaves one alone that has had enough of our calls', async () => {
        proxy.handle = answeringHttp('GetBalance', 429);
        const [payment] = await pay({ coins: [ONE_SUI] });

        await runPass();

        expect(await readReceived(payment)).toBe(995_000_000n);
        expect(proxy.calls.map(({ method }) => method)).toEqual(['GetBalance', 'ExecuteTransaction']);
      });
    });

    it('asks the nodes nothing while there is nothing to do', async () => {
      await runPass();

      expect(proxy.calls).toEqual([]);
    });

    it('signs nothing more once it is told to stop', async () => {
      const sweeper = createSweeper({ batchSize: 1 });
      await pay(...Array.from({ length: 20 }, () => ({ coins: [ONE_SUI] })));
      sweeper.start();
      await eventually(() => {
        expect(proxy.calls.map(({ method }) => method)).toContain('ExecuteTransaction');
      }, { timeout: 20_000 });

      await sweeper.stop();

      const statuses = await listStatuses();
      expect(statuses.length).toBeLessThan(20);
      expect(new Set(statuses)).toEqual(new Set(['included']));
    });

    describe('many payments through the real queue', () => {
      it('persists validUntil (epoch + 1) on every Sui operator_txs row', async () => {
        const currentEpoch = await sui.readEpoch();
        await pay({ coins: [ONE_SUI] });

        await runPass();

        const [tx] = await listTransactions();
        expect(tx?.status).toBe('included');
        expect(tx?.validUntil).not.toBeNull();
        expect(BigInt(tx?.validUntil ?? '0')).toBeGreaterThanOrEqual(currentEpoch + 1n);
      });

      it('starts with one gas coin and sweeps 60 payments in 3 batched PTBs', async () => {
        await useWallet({ coins: [10n * ONE_SUI] });
        const payments = await pay(...Array.from({ length: 60 }, () => ({ coins: [ONE_SUI] })));

        const flowSweeper = createSweeper({ inFlightPollMs: 200, batchRetryDelayMs: 100 });
        const startedAt = performance.now();
        flowSweeper.start();
        try {
          await eventually(
            async () => {
              const txs = await listTransactions();
              expect(txs).toHaveLength(3);
              expect(txs.every((t) => t.status === 'included')).toBe(true);
            },
            { timeout: 60_000, interval: 100 },
          );
        } finally {
          await flowSweeper.stop();
        }
        const elapsedSec = (performance.now() - startedAt) / 1_000;
        expect(60 / elapsedSec).toBeGreaterThanOrEqual(10);

        expect(logs.filter((l) => l.message === 'sweep_batch_failed')).toHaveLength(0);
        const { inCoins, inBalance } = await sui.readBalance(wallet);
        expect(inCoins).toBe(0n);
        expect(inBalance).toBeGreaterThan(9n * ONE_SUI);
        await eventually(
          async () => {
            expect(await Promise.all(payments.map((p) => readReceived(p)))).toEqual(
              payments.map(() => 995_000_000n),
            );
          },
          { timeout: 10_000, interval: 100 },
        );
      }, 90_000);

      it('sweeps a single due payment immediately without waiting for a batch to fill', async () => {
        const [payment] = await pay({ coins: [ONE_SUI] });

        const flowSweeper = createSweeper();
        flowSweeper.start();
        try {
          await eventually(
            async () => {
              expect(await readReceived(payment)).toBe(995_000_000n);
            },
            { timeout: 20_000, interval: 100 },
          );
        } finally {
          await flowSweeper.stop();
        }
        expect(await listTransactions()).toHaveLength(1);
      }, 30_000);

      it('bisects a batched PTB when one payment aborts mid-flight without penalizing healthy ones', async () => {
        const paused = await issueCoin();
        const [bad, ...healthy] = await pay(
          { coin: paused, coins: [2_000_000n] },
          { coins: [ONE_SUI] },
          { coins: [ONE_SUI] },
          { coins: [ONE_SUI] },
        );
        // Let solo simulations pass, then pause the coin before combined batch simulation.
        let seenSims = 0;
        proxy.handle = (method, pass) => {
          if (method === 'SimulateTransaction') {
            seenSims += 1;
            if (seenSims === 5) {
              return paused.pause().then(() => pass());
            }
          }
          return pass();
        };

        const flowSweeper = createSweeper({ batchRetryDelayMs: 100 });
        flowSweeper.start();
        try {
          await eventually(
            async () => {
              expect(logs).toContainEqual(expect.objectContaining({ message: 'sweep_bisected' }));
              expect((await readBalance(bad)).attempts).toBeGreaterThanOrEqual(1);
              expect(await Promise.all(healthy.map((p) => readReceived(p)))).toEqual(
                healthy.map(() => 995_000_000n),
              );
            },
            { timeout: 30_000, interval: 150 },
          );
        } finally {
          await flowSweeper.stop();
        }
      }, 45_000);

      it('sweeps the good payments next to frozen and paused coins', async () => {
        const paused = await issueCoin();
        const [frozenPayment, pausedPayment, ...healthy] = await pay(
          { coin, coins: [2_000_000n] },
          { coin: paused, coins: [2_000_000n] },
          ...Array.from({ length: 10 }, () => ({ coins: [ONE_SUI] })),
        );
        await paused.pause();
        await coin.freeze(destinationOf(frozenPayment));

        let injectedPrecondition = false;
        proxy.handle = (method, pass) => {
          if (method === 'ExecuteTransaction' && !injectedPrecondition) {
            injectedPrecondition = true;
            return Promise.resolve(
              new Response(null, {
                headers: {
                  'content-type': 'application/grpc-web+proto',
                  'grpc-status': '9',
                  'grpc-message': 'object%20version%20conflict',
                },
              }),
            );
          }
          return pass();
        };

        const flowSweeper = createSweeper();
        flowSweeper.start();
        try {
          await eventually(
            async () => {
              const received = await Promise.all(healthy.map((p) => readReceived(p)));
              expect(received.filter((amt) => amt === 995_000_000n).length).toBeGreaterThanOrEqual(
                9,
              );
            },
            { timeout: 45_000, interval: 250 },
          );
        } finally {
          await flowSweeper.stop();
        }

        expect((await readBalance(frozenPayment)).attempts).toBeGreaterThanOrEqual(1);
        expect((await readBalance(pausedPayment)).attempts).toBeGreaterThanOrEqual(1);
      }, 60_000);

      it('loses no payment and sweeps none twice after a crash that also empties Valkey', async () => {
        const payments = await pay(...Array.from({ length: 16 }, () => ({ coins: [ONE_SUI] })));

        const first = createSweeper({ leaseHolder: 'sui-before-crash', batchSize: 4 });
        first.start();
        await eventually(() => {
          expect(proxy.calls.map(({ method }) => method)).toContain('ExecuteTransaction');
        }, { timeout: 20_000 });
        await first.stop();

        await redis.flushdb();

        const second = createSweeper({ leaseHolder: 'sui-after-crash', batchSize: 4 });
        second.start();
        try {
          await eventually(
            async () => {
              const received = await Promise.all(payments.map((p) => readReceived(p)));
              expect(received.every((amt) => amt === 995_000_000n)).toBe(true);
            },
            { timeout: 60_000, interval: 250 },
          );
        } finally {
          await second.stop();
        }

        expect(await listTransactions()).toHaveLength(4);
      }, 90_000);

      it('discovers and sweeps a newly created Registry #1 in a separate tx without restarting', async () => {
        const [firstReg0] = await pay({ coins: [ONE_SUI] });
        await runPass();
        expect(await readReceived(firstReg0)).toBe(995_000_000n);
        expect(await listTransactions()).toHaveLength(1);

        // Create Registry #1 on-chain WITHOUT updating sui.snapshot or recreating engine/signing.
        const registry1Id = await sui.createRegistry();
        expect(registry1Id).not.toBe(sui.deployment.anchor);

        const reg0Snapshot = sui.snapshot;
        const reg1Snapshot = {
          ...sui.snapshot,
          schemeDeployments: sui.snapshot.schemeDeployments.map((d) =>
            d.caip2 === NETWORK
              ? { ...d, anchor: registry1Id, registries: [registry1Id] as [string] }
              : d,
          ),
        };
        const minted0 = await mintPayment(sui.nativeCoin, randomAddress(), reg0Snapshot);
        const minted1 = await mintPayment(sui.nativeCoin, randomAddress(), reg1Snapshot);
        const p0 = await insertPayment(dataSource, minted0);
        const p1 = await insertPayment(dataSource, minted1);
        await sui.pay(
          { to: p0.depositAddress, coins: [ONE_SUI] },
          { to: p1.depositAddress, coins: [ONE_SUI] },
        );
        await recordTransfers(dataSource, p0, arrivalAt(p0, { amount: String(ONE_SUI) }));
        await recordTransfers(dataSource, p1, arrivalAt(p1, { amount: String(ONE_SUI) }));

        await runPass();

        expect(await readReceived(p0)).toBe(995_000_000n);
        expect(await readReceived(p1)).toBe(995_000_000n);
        const txs = await listTransactions();
        expect(txs).toHaveLength(3);
        expect(txs.every(({ status }) => status === 'included')).toBe(true);
        const laterDigests = txs.slice(1).map(({ digests }) => digests);
        expect(laterDigests).toHaveLength(2);
        expect(laterDigests.every((group) => group.length === 1)).toBe(true);
      });
    });
  });

  describe('on a network with short epochs', () => {
    const resources = new AsyncDisposableStack();

    beforeAll(async () => {
      sui = await SuiNetwork.start(resources, { epochMs: 2_000 });
    });

    afterAll(() => resources.disposeAsync());

    it('gives a transaction up when its epochs are over, and signs a new one', async () => {
      const [payment] = await pay({ coins: [ONE_SUI] });
      proxy.handle = failing('ExecuteTransaction');
      await runPass();
      await sui.waitForEpoch((await sui.readEpoch()) + 2n);
      proxy.recover();

      await runPass();
      expect(await listStatuses()).toEqual(['expired']);
      await skipWaiting();
      await runPass();

      expect(await listStatuses()).toEqual(['expired', 'included']);
      expect(await readReceived(payment)).toBe(995_000_000n);
    });
  });
});
