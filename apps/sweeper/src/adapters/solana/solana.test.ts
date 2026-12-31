import { randomBytes } from 'node:crypto';
import { RpcProviderPool, type ProviderEntry } from '@app/chain';
import {
  OperatorTxEntity,
  UnsweptBalanceEntity,
  createRedisClient,
  type PaymentEntity,
} from '@app/db';
import { createLogger } from '@app/domain';
import { LocalKms, SigningService, solanaSigningDriver } from '@app/signing';
import {
  address,
  getAddressEncoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
} from '@solana/kit';
import { createRegistryClient, getSnapshot, type Asset } from '@zkpay/registry';
import { TOKEN_2022_PROGRAM_ID, formatSolanaAddress } from '@zkpay/sdk/solana';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../../../../../test/eventually.js';
import {
  arrivalAt,
  insertPayment,
  mintPayment,
  recordTransfers,
} from '../../../../../test/payments.js';
import { providerAt } from '../../../../../test/provider-at.js';
import { HOOK_WITHOUT_PROGRAM, PAUSABLE } from '../../../../../test/solana/mint-extensions.js';
import {
  FINAL_AFTER_BLOCKS,
  SolanaNode,
  VALID_FOR_BLOCKS,
} from '../../../../../test/solana/solana-node.js';
import { SolanaVm, type Mint } from '../../../../../test/solana/solana-vm.js';
import { REDIS_URL, openEmptyDatabase } from '../../../../../test/stores.js';
import { DualSourcePriceReader } from '../../core/economics.js';
import type { NetworkSweeper } from '../../core/sweep-flow.js';
import { createNetworkSweeper, type CreateSweeperOptions } from '../../create-sweeper.js';

const NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';

interface SweeperOptions extends Partial<CreateSweeperOptions> {
  readonly providers?: readonly ProviderEntry[];
}

const randomAddress = (): Address => address(formatSolanaAddress(randomBytes(32)));

const newerMint = randomAddress();
const NEWER_TOKEN: Asset = {
  id: `${NETWORK}/token:${newerMint}`,
  network: NETWORK,
  symbol: 'NEW',
  name: 'A token of the newer program',
  decimals: 6,
  standard: 'token-2022',
  contract: newerMint,
  tokenProgram: TOKEN_2022_PROGRAM_ID,
  sweepThreshold: '1000000',
  minAmount: '1000000',
};
const listed = getSnapshot();
const snapshot = { ...listed, assets: [...listed.assets, NEWER_TOKEN] };
const registry = createRegistryClient(snapshot);

function assetOf(symbol: string): Asset {
  const found = snapshot.assets.find((a) => a.network === NETWORK && a.symbol === symbol);
  if (found === undefined) throw new Error(`${NETWORK} has no ${symbol}`);
  return found;
}

const mintOf = ({ contract, tokenProgram }: Asset): Mint => ({
  address: address(contract ?? ''),
  tokenProgram: address(tokenProgram ?? ''),
});

const SOL = assetOf('SOL');
const USDC = assetOf('USDC');
const usdc = mintOf(USDC);
const newer = mintOf(NEWER_TOKEN);

describe('SolanaSweepAdapter', () => {
  let dataSource: DataSource;
  let redis: Redis;
  let vm: SolanaVm;
  let node: SolanaNode;
  let wallet: Address;
  let sweeper: NetworkSweeper;
  let logs: { readonly message: string; readonly level: string }[];

  const signing = new SigningService({
    kms: new LocalKms({ ed25519Seeds: { ours: randomBytes(32) }, nodeEnv: 'test' }),
    registry,
    familyKeyIds: { solana: 'ours' },
  });

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
    redis = createRedisClient(REDIS_URL);
    wallet = address(await signing.getAddress(solanaSigningDriver));
  });

  beforeEach(async () => {
    await redis.flushdb();
    await dataSource.query('TRUNCATE payments, operator_txs CASCADE');
    vm = await SolanaVm.create(registry.getSchemeDeployment(NETWORK, 'solana/1')?.anchor ?? '');
    vm.fundWallet(wallet);
    vm.installMint(usdc);
    await vm.run([vm.createTokenAccount(vm.treasury, usdc)]);
    node = await SolanaNode.start(vm);
    logs = [];
    sweeper = createSweeper();
  });

  afterEach(async () => {
    await node.stop();
  });

  afterAll(async () => {
    await Promise.all([redis.quit(), dataSource.destroy()]);
  });

  function createSweeper({
    providers = [providerAt(node.url)],
    ...change
  }: SweeperOptions = {}): NetworkSweeper {
    return createNetworkSweeper({
      network: NETWORK,
      leaseHolder: 'ours',
      dataSource,
      redis,
      registry,
      pool: new RpcProviderPool({ network: NETWORK, providers }),
      signing,
      margin: 1.5,
      pollMs: 5,
      logger: createLogger('test', {
        sink: (line) => logs.push(JSON.parse(line) as (typeof logs)[number]),
      }),
      ...change,
    });
  }

  async function pay(
    asset: Asset,
    amount: bigint,
    destination = randomAddress(),
  ): Promise<PaymentEntity> {
    const minted = await mintPayment(asset, destination, snapshot);
    const payment = await insertPayment(dataSource, minted);
    const deposit = address(payment.depositAddress);
    await vm.run(
      asset.contract === null
        ? [vm.transferSol(deposit, amount)]
        : vm.payToken(deposit, mintOf(asset), amount),
    );
    await recordTransfers(dataSource, payment, arrivalAt(payment, { amount: String(amount) }));
    return payment;
  }

  const destinationOf = ({ destination }: PaymentEntity): Address =>
    address(formatSolanaAddress(destination));

  const listTransactions = (): Promise<OperatorTxEntity[]> =>
    dataSource.getRepository(OperatorTxEntity).find({ order: { createdAt: 'ASC' } });

  const listStatuses = async (): Promise<string[]> =>
    (await listTransactions()).map(({ status }) => status);

  const readBalance = ({ digest }: PaymentEntity): Promise<UnsweptBalanceEntity> =>
    dataSource.getRepository(UnsweptBalanceEntity).findOneByOrFail({ digest });

  const breakMethod = (broken: string): void => {
    node.isBrokenFor = ({ method }) => method === broken;
  };

  describe('sends the merchant what was paid', () => {
    it('in a transaction for each payment', async () => {
      const coins = await pay(SOL, 10_000_000n);
      const tokens = await pay(USDC, 2_000_000n);

      await sweeper.runPassOnce();

      expect(vm.lamportBalance(destinationOf(coins))).toBe(9_950_000n);
      expect(vm.lamportBalance(address(coins.depositAddress))).toBe(0n);
      expect(vm.tokenBalance(destinationOf(tokens), usdc)).toBe(1_990_000n);
      expect(vm.tokenBalance(vm.treasury, usdc)).toBe(10_000n);
      const transactions = await listTransactions();
      expect(transactions.map(({ digests }) => digests)).toEqual(
        expect.arrayContaining([[coins.digest], [tokens.digest]]),
      );
      expect(transactions.map(({ status }) => status)).toEqual(['broadcast', 'broadcast']);
    });

    it('of a token from the newer program, as long as its hook names no program', async () => {
      vm.installMint(newer, HOOK_WITHOUT_PROGRAM);
      await vm.run([vm.createTokenAccount(vm.treasury, newer)]);
      const payment = await pay(NEWER_TOKEN, 2_000_000n);

      await sweeper.runPassOnce();

      expect(vm.tokenBalance(destinationOf(payment), newer)).toBe(1_990_000n);
    });

    it('in full when the treasury has no account for the token, and says so', async () => {
      vm.installMint(newer);
      const payment = await pay(NEWER_TOKEN, 2_000_000n);

      await sweeper.runPassOnce();

      expect(vm.tokenBalance(destinationOf(payment), newer)).toBe(2_000_000n);
      expect(logs).toContainEqual(
        expect.objectContaining({ level: 'warn', message: 'treasury_gets_no_fee' }),
      );
    });

    it('of many payments in one pass', async () => {
      const payments: PaymentEntity[] = [];
      for (let i = 0; i < 50; i += 1) payments.push(await pay(SOL, 10_000_000n));

      await sweeper.runPassOnce();

      expect(payments.map((payment) => vm.lamportBalance(destinationOf(payment)))).toEqual(
        payments.map(() => 9_950_000n),
      );
    });
  });

  it('books exactly what its transactions cost', async () => {
    await pay(SOL, 10_000_000n);
    await pay(USDC, 2_000_000n);
    const before = vm.lamportBalance(wallet);

    await sweeper.runPassOnce();

    const booked = (await listTransactions()).map(({ feeCap }) => BigInt(feeCap));
    expect(before - vm.lamportBalance(wallet)).toBe(booked.reduce((sum, cost) => sum + cost));
  });

  it('has at most 50 transactions under way', async () => {
    for (let i = 0; i < 51; i += 1) await pay(SOL, 10_000_000n);
    node.isCrowded = true;

    await sweeper.runPassOnce();
    await sweeper.runPassOnce();

    expect(await listTransactions()).toHaveLength(50);
  });

  it('sweeps a payment to our own wallet like any other', async () => {
    const payment = await pay(SOL, 10_000_000n, wallet);

    await sweeper.runPassOnce();

    expect(vm.lamportBalance(address(payment.depositAddress))).toBe(0n);
    expect(await listTransactions()).toMatchObject([
      { status: 'broadcast', feeCap: expect.stringMatching(/^5\d{3}$/) as string },
    ]);
  });

  it('asks the nodes nothing while there is nothing to do', async () => {
    await sweeper.runPassOnce();

    expect(node.calls).toEqual([]);
  });

  describe('with several nodes', () => {
    let other: SolanaNode;

    beforeEach(async () => {
      other = await SolanaNode.start(vm);
    });

    afterEach(async () => {
      await other.stop();
    });

    it('asks another one when one leaves out what a sweep costs', async () => {
      node.simulationChange = { fee: null };
      const providers = [providerAt(node.url), providerAt(other.url, { name: 'other' })];
      sweeper = createSweeper({ providers });
      const payment = await pay(SOL, 10_000_000n);

      await sweeper.runPassOnce();

      expect(vm.lamportBalance(destinationOf(payment))).toBe(9_950_000n);
    });

    it('sends through each that speaks JSON-RPC, with its key', async () => {
      const headers = { authorization: 'Bearer secret' };
      const providers = [
        providerAt('http://127.0.0.1:9', { name: 'stream', transport: 'grpc' }),
        providerAt(node.url, { headers, transport: 'json-rpc' }),
        providerAt(other.url, { name: 'other' }),
      ];
      sweeper = createSweeper({ providers });
      await pay(SOL, 10_000_000n);

      await sweeper.runPassOnce();

      await eventually(() => {
        expect(node.sent.map((call) => call.headers.authorization)).toEqual(['Bearer secret']);
        expect(other.sent).toHaveLength(1);
      });
      expect(await listStatuses()).toEqual(['broadcast']);
    });
  });

  describe('counts a try against the payment', () => {
    it.each([
      [
        'whose deposit is frozen',
        (payment: PaymentEntity) => [vm.freeze(address(payment.depositAddress), usdc)],
        'deposit-token-account-frozen',
      ],
      [
        'whose destination is frozen',
        (payment: PaymentEntity) => [
          vm.createTokenAccount(destinationOf(payment), usdc),
          vm.freeze(destinationOf(payment), usdc),
        ],
        'destination-frozen',
      ],
    ])('%s', async (_, freeze, reason) => {
      const payment = await pay(USDC, 2_000_000n);
      await vm.run(freeze(payment));

      await sweeper.runPassOnce();

      expect(await readBalance(payment)).toMatchObject({
        attempts: 1,
        lastError: `The program holds the money back: ${reason}`,
      });
      expect(await listTransactions()).toEqual([]);
    });

    it('that is too small to open the wallet it goes to', async () => {
      const lowThreshold = { ...SOL, sweepThreshold: '2' };
      sweeper = createSweeper({
        registry: createRegistryClient({ ...snapshot, assets: [lowThreshold] }),
      });
      const payment = await pay(SOL, vm.rentMinimum);

      await sweeper.runPassOnce();

      expect(await readBalance(payment)).toMatchObject({
        attempts: 1,
        lastError: 'The program holds the money back: destination-below-rent',
      });
    });

    it('whose token does not exist', async () => {
      const minted = await mintPayment(NEWER_TOKEN, randomAddress(), snapshot);
      const payment = await insertPayment(dataSource, minted);
      await recordTransfers(dataSource, payment, arrivalAt(payment, { amount: '2000000' }));

      await sweeper.runPassOnce();

      expect(await readBalance(payment)).toMatchObject({
        attempts: 1,
        lastError: 'The mint does not exist',
      });
    });

    it('whose token turned into one that its issuer controls', async () => {
      vm.installMint(newer);
      const payment = await pay(NEWER_TOKEN, 2_000_000n);
      vm.installMint(newer, PAUSABLE);

      await sweeper.runPassOnce();

      expect(await readBalance(payment)).toMatchObject({
        attempts: 1,
        lastError: 'The issuer can pause the token',
      });
      expect(await listTransactions()).toEqual([]);
    });

    it('whose sweep would fail, and keeps the start of the error', async () => {
      const payment = await pay(SOL, 10_000_000n);
      const err = { InstructionError: [2, { BorshIoError: 'x'.repeat(600) }] };
      node.simulationChange = { err };

      await sweeper.runPassOnce();

      expect(await readBalance(payment)).toMatchObject({
        attempts: 1,
        lastError: `The sweep would fail: ${JSON.stringify(err).slice(0, 500)}`,
      });
      expect(await listTransactions()).toEqual([]);
    });

    it('whose transaction failed on the chain', async () => {
      const payment = await pay(SOL, 10_000_000n);
      node.isCrowded = true;
      await sweeper.runPassOnce();
      const [sent] = await listTransactions();
      const err = { InstructionError: [2, { Custom: 1 }] };
      node.outcomes.set(sent?.txHash ?? '', err);

      await sweeper.runPassOnce();

      expect(await listStatuses()).toEqual(['reverted']);
      expect(await readBalance(payment)).toMatchObject({
        attempts: 1,
        lastError: `The transaction failed: ${JSON.stringify(err)}`,
      });
    });
  });

  describe('looks again later', () => {
    const expectPostponed = async (payment: PaymentEntity): Promise<void> => {
      const { attempts, lastError, operatorTxId, nextAttemptAt } = await readBalance(payment);
      expect({ attempts, lastError, operatorTxId }).toEqual({
        attempts: 0,
        lastError: null,
        operatorTxId: null,
      });
      expect(nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());
    };

    it.each([
      ['nothing is left', 0n],
      ['too little has arrived since', 1_999_999n],
    ])('when somebody else has swept the deposit and %s', async (_, amount) => {
      const payment = await pay(SOL, 10_000_000n);
      await vm.run([vm.sweepNative(vm.deposit(destinationOf(payment), payment.digest))]);
      if (amount > 0n) await vm.run([vm.transferSol(address(payment.depositAddress), amount)]);

      await sweeper.runPassOnce();

      await expectPostponed(payment);
    });

    it.each([
      ['is not about the sweep', { err: 'ClusterMaintenance' }, 'ClusterMaintenance'],
      ['is about the rent of an account', { err: { InsufficientFundsForRent: { account_index: 1 } } }, 'Rent'],
      ['leaves out what the program says', { logs: null }, 'leaves out'],
    ])('when the simulation %s, and says so', async (_, change, reason) => {
      const payment = await pay(SOL, 10_000_000n);
      node.simulationChange = change;

      await sweeper.runPassOnce();

      await expectPostponed(payment);
      expect(logs).toMatchObject([
        {
          level: 'warn',
          message: 'sweep_not_simulated',
          digest: payment.digest.toString('hex'),
          error: { message: expect.stringContaining(reason) as string },
        },
      ]);
    });

    it('when no node can simulate 20 sweeps, and goes on with the one after them', async () => {
      const unclear: PaymentEntity[] = [];
      while (unclear.length < 20) unclear.push(await pay(SOL, 10_000_000n));
      const last = await pay(SOL, 10_000_000n);
      const deposit = Buffer.from(getAddressEncoder().encode(address(last.depositAddress)));
      node.isBrokenFor = ({ method, params: [transaction] }) =>
        method === 'simulateTransaction' &&
        !Buffer.from(transaction as string, 'base64').includes(deposit);

      await sweeper.runPassOnce();

      await Promise.all(unclear.map(expectPostponed));
      expect(vm.lamportBalance(destinationOf(last))).toBe(9_950_000n);
    });

    it('when the fee does not cover a new account for the merchant', async () => {
      const source = (symbol: string) =>
        Promise.resolve({ priceUsd: symbol === 'SOL' ? 200 : 1, observedAtMs: Date.now() });
      const prices = new DualSourcePriceReader({ primary: source, secondary: source });
      sweeper = createSweeper({ prices });
      const small = await pay(USDC, 5_000_000n);
      const large = await pay(USDC, 100_000_000n);

      await sweeper.runPassOnce();

      expect(vm.tokenBalance(destinationOf(large), usdc)).toBe(99_500_000n);
      expect(vm.tokenBalance(address(small.depositAddress), usdc)).toBe(5_000_000n);
      expect(await readBalance(small)).toMatchObject({ attempts: 0, operatorTxId: null });
    });
  });

  describe('follows a transaction', () => {
    it('until the chain has confirmed it', async () => {
      node.confirmationStatus = 'processed';
      await pay(SOL, 10_000_000n);
      await sweeper.runPassOnce();
      await sweeper.runPassOnce();
      expect(await listStatuses()).toEqual(['broadcast']);
      node.confirmationStatus = 'confirmed';

      await sweeper.runPassOnce();

      expect(await listStatuses()).toEqual(['included']);
      expect(node.sent).toHaveLength(1);
    });

    it('and sends the same bytes again until it is mined', async () => {
      const payment = await pay(SOL, 10_000_000n);
      node.isCrowded = true;
      await sweeper.runPassOnce();
      node.isCrowded = false;

      await sweeper.runPassOnce();

      expect(node.sent.map(({ params }) => params[0])).toEqual([
        node.sent[0]?.params[0],
        node.sent[0]?.params[0],
      ]);
      expect(vm.lamportBalance(destinationOf(payment))).toBe(9_950_000n);
    });

    it('that a crash kept from being sent', async () => {
      const payment = await pay(SOL, 10_000_000n);
      breakMethod('sendTransaction');
      await sweeper.runPassOnce();
      expect(await listStatuses()).toEqual(['signed']);
      breakMethod('none');

      await createSweeper().runPassOnce();

      expect(await listStatuses()).toEqual(['broadcast']);
      expect(vm.lamportBalance(destinationOf(payment))).toBe(9_950_000n);
    });

    it('and sends it until the last block that can take it is final', async () => {
      await pay(SOL, 10_000_000n);
      node.isCrowded = true;
      await sweeper.runPassOnce();

      node.mineBlocks(VALID_FOR_BLOCKS + FINAL_AFTER_BLOCKS);
      await sweeper.runPassOnce();
      expect(await listStatuses()).toEqual(['broadcast']);
      expect(node.sent).toHaveLength(2);

      node.mineBlocks(1);
      await sweeper.runPassOnce();
      expect(await listStatuses()).toEqual(['expired', 'broadcast']);
    });

    it('and offers more in a new one when it is too late for the first', async () => {
      const payment = await pay(SOL, 10_000_000n);
      node.isCrowded = true;
      await sweeper.runPassOnce();
      node.outliveTransactions();
      node.isCrowded = false;

      await sweeper.runPassOnce();

      const [late, next] = await listTransactions();
      expect([late?.status, next?.status]).toEqual(['expired', 'broadcast']);
      expect(BigInt(next?.feeCap ?? 0)).toBeGreaterThan(BigInt(late?.feeCap ?? 0));
      expect(vm.lamportBalance(destinationOf(payment))).toBe(9_950_000n);
      expect(await readBalance(payment)).toMatchObject({ attempts: 0 });
    });
  });

  describe('blames no payment', () => {
    it.each(['getBalance', 'getLatestBlockhash', 'getMultipleAccounts'])(
      'for nodes that cannot answer %s',
      async (method) => {
        const payment = await pay(USDC, 2_000_000n);
        breakMethod(method);

        await expect(sweeper.runPassOnce()).rejects.toThrow('All RPC providers failed');

        expect(await readBalance(payment)).toMatchObject({ attempts: 0, lastError: null });
        expect(await listTransactions()).toEqual([]);
      },
    );

    it('for nodes that refuse its transaction, and offers it to them again', async () => {
      const payment = await pay(SOL, 10_000_000n);
      node.refusal = 'Blockhash not found';
      await sweeper.runPassOnce();
      expect(await listStatuses()).toEqual(['signed']);
      expect(logs).toContainEqual(
        expect.objectContaining({
          level: 'warn',
          message: 'sweep_not_accepted',
          reason: 'node: RPC error -32002: Blockhash not found',
        }),
      );
      node.refusal = null;

      await sweeper.runPassOnce();

      expect(await listStatuses()).toEqual(['broadcast']);
      expect(vm.lamportBalance(destinationOf(payment))).toBe(9_950_000n);
      expect(await readBalance(payment)).toMatchObject({ attempts: 0 });
    });

    it.each([
      ['empty', 0n],
      ['nearly empty', 9_999_999n],
    ])('for a wallet of ours that is %s', async (_, lamports) => {
      const payment = await pay(SOL, 10_000_000n);
      vm.setLamports(wallet, lamports);

      await expect(sweeper.runPassOnce()).rejects.toThrow(`${wallet} cannot pay for the next sweep`);

      expect(await readBalance(payment)).toMatchObject({ attempts: 0, lastError: null });
      expect(await listTransactions()).toEqual([]);
    });

    it('for a wallet of ours that can pay for some of the transactions', async () => {
      await pay(SOL, 10_000_000n);
      await pay(SOL, 10_000_000n);
      vm.setLamports(wallet, 10_008_000n);

      await sweeper.runPassOnce();

      expect(await listStatuses()).toEqual(['broadcast']);
      expect(logs).toContainEqual(
        expect.objectContaining({ level: 'warn', message: 'sweeper_wallet_low' }),
      );
    });

    it('for a wallet of ours that needs its money for a transaction under way', async () => {
      node.isCrowded = true;
      vm.setLamports(wallet, 10_008_000n);
      await pay(SOL, 10_000_000n);
      await sweeper.runPassOnce();
      const next = await pay(SOL, 10_000_000n);

      await expect(sweeper.runPassOnce()).rejects.toThrow(`${wallet} cannot pay for the next sweep`);

      expect(await readBalance(next)).toMatchObject({ attempts: 0, operatorTxId: null });
    });
  });

  it('signs nothing more once it is told to stop', async () => {
    for (let i = 0; i < 20; i += 1) await pay(SOL, 10_000_000n);
    node.answerAfterMs = 50;
    sweeper.start();
    await eventually(() => {
      expect(node.sent.length).toBeGreaterThan(0);
    }, { timeout: 20_000 });

    await sweeper.stop();

    const transactions = await listTransactions();
    expect(transactions.length).toBeLessThan(20);
    expect(transactions.map(({ status }) => status)).toEqual(transactions.map(() => 'broadcast'));
    await createSweeper().runPassOnce();
    expect(await listTransactions()).toHaveLength(20);
  });

  describe('many payments through the real queue', () => {
    it('sweeps 100 payments in SOL and USDC, at least 10 each second', async () => {
      const solPayments: PaymentEntity[] = [];
      const usdcPayments: PaymentEntity[] = [];
      for (let i = 0; i < 50; i += 1) {
        solPayments.push(await pay(SOL, 10_000_000n));
        usdcPayments.push(await pay(USDC, 2_000_000n));
      }

      const flowSweeper = createSweeper({ pollMs: 60_000, inFlightPollMs: 50, batchRetryDelayMs: 25 });
      const startedAt = performance.now();
      flowSweeper.start();
      try {
        await eventually(
          async () => {
            const txs = await listTransactions();
            expect(txs).toHaveLength(100);
            expect(txs.every((t) => t.status === 'included')).toBe(true);
          },
          { timeout: 45_000, interval: 100 },
        );
      } finally {
        await flowSweeper.stop();
      }
      const elapsedSec = (performance.now() - startedAt) / 1_000;
      const tps = 100 / elapsedSec;
      expect(tps).toBeGreaterThanOrEqual(10);

      for (const payment of solPayments) {
        expect(vm.lamportBalance(destinationOf(payment))).toBe(9_950_000n);
      }
      for (const payment of usdcPayments) {
        expect(vm.tokenBalance(destinationOf(payment), usdc)).toBe(1_990_000n);
      }
    }, 60_000);

    it('sweeps 20 good payments next to frozen and paused tokens and transactions that expire', async () => {
      vm.installMint(newer, PAUSABLE);
      await vm.run([vm.createTokenAccount(vm.treasury, newer)]);
      const pausedPayment = await pay(NEWER_TOKEN, 2_000_000n);

      const frozenPayment = await pay(USDC, 2_000_000n);
      await vm.run([
        vm.createTokenAccount(destinationOf(frozenPayment), usdc),
        vm.freeze(destinationOf(frozenPayment), usdc),
      ]);

      const healthySol: PaymentEntity[] = [];
      for (let i = 0; i < 20; i += 1) {
        healthySol.push(await pay(SOL, 10_000_000n));
      }

      const flowSweeper = createSweeper({ pollMs: 60_000, inFlightPollMs: 50, batchRetryDelayMs: 25 });
      flowSweeper.start();
      try {
        await eventually(
          async () => {
            const txs = await listTransactions();
            expect(txs).toHaveLength(20);
            expect(txs.every((t) => t.status === 'included')).toBe(true);
          },
          { timeout: 30_000, interval: 150 },
        );
      } finally {
        await flowSweeper.stop();
      }

      for (const payment of healthySol) {
        expect(vm.lamportBalance(destinationOf(payment))).toBe(9_950_000n);
      }
      expect((await readBalance(pausedPayment)).attempts).toBeGreaterThanOrEqual(1);
      expect((await readBalance(frozenPayment)).attempts).toBeGreaterThanOrEqual(1);

      const expiring = await pay(SOL, 10_000_000n);
      node.isCrowded = true;
      await sweeper.runPassOnce();
      node.outliveTransactions();
      await sweeper.runPassOnce();
      const afterFirstExpiry = await readBalance(expiring);
      expect(afterFirstExpiry.nextAttemptAt?.getTime() ?? Infinity).toBeLessThanOrEqual(
        Date.now() + 2_000,
      );

      await sweeper.runPassOnce();
      node.outliveTransactions();
      await sweeper.runPassOnce();
      const afterSecondExpiry = await readBalance(expiring);
      expect(afterSecondExpiry.nextAttemptAt?.getTime() ?? 0).toBeGreaterThan(Date.now() + 30_000);
    }, 60_000);

    it('loses no payment and sweeps none twice after a crash that also empties Valkey', async () => {
      const payments: PaymentEntity[] = [];
      for (let i = 0; i < 24; i += 1) {
        payments.push(await pay(SOL, 10_000_000n));
      }

      node.answerAfterMs = 25;
      const first = createSweeper({
        leaseHolder: 'sol-before-crash',
        pollMs: 60_000,
        inFlightPollMs: 50,
      });
      first.start();
      await eventually(() => {
        expect(node.sent.length).toBeGreaterThanOrEqual(2);
      }, { timeout: 20_000 });
      await first.stop();

      await redis.flushdb();
      node.answerAfterMs = 0;

      const second = createSweeper({
        leaseHolder: 'sol-after-crash',
        pollMs: 60_000,
        inFlightPollMs: 50,
      });
      second.start();
      try {
        await eventually(
          async () => {
            const txs = await listTransactions();
            expect(txs).toHaveLength(24);
            expect(txs.every((t) => t.status === 'included')).toBe(true);
          },
          { timeout: 30_000, interval: 150 },
        );
      } finally {
        await second.stop();
      }

      for (const payment of payments) {
        expect(vm.lamportBalance(destinationOf(payment))).toBe(9_950_000n);
      }
    }, 60_000);

    it('omits CreateIdempotent on repeat token sweeps to an existing merchant ATA and still recovers if closed', async () => {
      const merchant = randomAddress();
      await pay(USDC, 2_000_000n, merchant);
      await sweeper.runPassOnce();
      const firstTx = (await listTransactions())[0];
      if (firstTx === undefined) throw new Error('expected first tx');
      const firstMsg = getCompiledTransactionMessageDecoder().decode(
        getTransactionDecoder().decode(firstTx.rawTx).messageBytes,
      );
      if (firstMsg.version !== 0) throw new Error('expected v0 message');
      expect(firstMsg.instructions).toHaveLength(4);

      node.outliveTransactions();
      await dataSource.query('TRUNCATE operator_txs, unswept_balances CASCADE');
      sweeper = createSweeper();
      await pay(USDC, 2_000_000n, merchant);
      await sweeper.runPassOnce();
      const repeatTx = (await listTransactions())[0];
      if (repeatTx === undefined) throw new Error('expected repeat tx');
      const repeatMsg = getCompiledTransactionMessageDecoder().decode(
        getTransactionDecoder().decode(repeatTx.rawTx).messageBytes,
      );
      if (repeatMsg.version !== 0) throw new Error('expected v0 message');
      expect(repeatMsg.instructions).toHaveLength(3);
      expect(vm.tokenBalance(merchant, usdc)).toBe(3_980_000n);
    });
  });
});
