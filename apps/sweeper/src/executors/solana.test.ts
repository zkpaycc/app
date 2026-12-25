import { randomBytes } from 'node:crypto';
import { RpcProviderPool, type ProviderEntry } from '@app/chain';
import {
  OperatorTxEntity,
  UnsweptBalanceEntity,
  createRedisClient,
  type PaymentEntity,
} from '@app/db';
import { createLogger } from '@app/domain';
import { LocalDevKeyBackend, SigningService } from '@app/signing';
import { address, type Address } from '@solana/kit';
import { createRegistryClient, getSnapshot, type Asset } from '@zkpay/registry';
import { TOKEN_2022_PROGRAM_ID, formatSolanaAddress } from '@zkpay/sdk/solana';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  arrivalAt,
  insertPayment,
  mintPayment,
  openEmptyDatabase,
  recordTransfers,
} from '../../../../test/payments.js';
import { SolanaNode } from '../../../../test/solana/solana-node.js';
import { SolanaVm, type Mint } from '../../../../test/solana/solana-vm.js';
import { createNetworkSweeper, type CreateSweeperOptions } from '../create-sweeper.js';
import { DualSourcePriceReader } from '../economics.js';
import type { NetworkSweeper } from '../network-sweeper.js';

const NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const PAUSABLE_EXTENSION = 26;
const HOOK_EXTENSION = 14;

const randomAddress = (): Address => address(formatSolanaAddress(randomBytes(32)));

const snapshot = getSnapshot();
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
const registry = createRegistryClient({ ...snapshot, assets: [...snapshot.assets, NEWER_TOKEN] });

function assetOf(symbol: string): Asset {
  const found = snapshot.assets.find((a) => a.network === NETWORK && a.symbol === symbol);
  if (found === undefined) throw new Error(`${NETWORK} has no ${symbol}`);
  return found;
}

const SOL = assetOf('SOL');
const USDC = assetOf('USDC');

describe('SolanaSweepExecutor', () => {
  let dataSource: DataSource;
  let redis: Redis;
  let vm: SolanaVm;
  let node: SolanaNode;
  let usdc: Mint;
  let wallet: Address;
  let sweeper: NetworkSweeper;
  let logs: { readonly message: string; readonly level: string }[];

  const signing = new SigningService({
    backend: new LocalDevKeyBackend({ ed25519Seeds: { ours: randomBytes(32) }, nodeEnv: 'test' }),
    registry,
    solanaKeyId: 'ours',
  });

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
    redis = createRedisClient(REDIS_URL);
    wallet = address(await signing.getSolanaSignerAddress());
  });

  beforeEach(async () => {
    await redis.flushdb();
    await dataSource.query('TRUNCATE payments, operator_txs CASCADE');
    vm = await SolanaVm.create(registry.getSchemeDeployment(NETWORK, 'solana/1')?.anchor ?? '');
    vm.fundWallet(wallet);
    usdc = vm.createMintAt(USDC.contract ?? '');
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

  function createSweeper(
    change: Partial<CreateSweeperOptions> = {},
    providers: readonly ProviderEntry[] = [providerAt(node.url)],
  ): NetworkSweeper {
    return createNetworkSweeper({
      network: NETWORK,
      leaseHolder: 'ours',
      dataSource,
      redis,
      registry,
      pool: new RpcProviderPool({ network: NETWORK, providers, jitterMs: 0 }),
      signing,
      margin: 1.5,
      pollMs: 5,
      logger: createLogger('test', {
        sink: (line) => logs.push(JSON.parse(line) as (typeof logs)[number]),
      }),
      ...change,
    });
  }

  function providerAt(url: string, change: Partial<ProviderEntry> = {}): ProviderEntry {
    return {
      name: 'node',
      url,
      capabilities: {
        trace: false,
        archive: true,
        blockReceipts: false,
        maxLogRange: 0,
        maxOrList: 0,
      },
      ...change,
    };
  }

  async function pay(
    asset: Asset,
    amount: bigint,
    destination = randomAddress(),
  ): Promise<PaymentEntity> {
    const minted = await mintPayment(SOL, destination);
    const payment = await insertPayment(dataSource, { ...minted, asset: asset.id });
    const deposit = address(payment.depositAddress);
    await vm.run(
      asset.contract === null
        ? [vm.transferSol(deposit, amount)]
        : vm.payToken(deposit, mintOf(asset), amount),
    );
    await recordTransfers(dataSource, payment, arrivalAt(payment, { amount: String(amount) }));
    return payment;
  }

  const mintOf = ({ contract, tokenProgram }: Asset): Mint => ({
    address: address(contract ?? ''),
    tokenProgram: address(tokenProgram ?? ''),
  });

  const destinationOf = ({ destination }: PaymentEntity): Address =>
    address(formatSolanaAddress(destination));

  const lamportsOf = (owner: Address): bigint => vm.svm.getBalance(owner) ?? 0n;

  const listTransactions = (): Promise<OperatorTxEntity[]> =>
    dataSource.getRepository(OperatorTxEntity).find({ order: { createdAt: 'ASC' } });

  const listStatuses = async (): Promise<string[]> =>
    (await listTransactions()).map(({ status }) => status);

  const readBalance = ({ digest }: PaymentEntity): Promise<UnsweptBalanceEntity> =>
    dataSource.getRepository(UnsweptBalanceEntity).findOneByOrFail({ digest });

  describe('sends the merchant what was paid', () => {
    it('in a transaction for each payment', async () => {
      const coins = await pay(SOL, 10_000_000n);
      const tokens = await pay(USDC, 2_000_000n);

      await sweeper.runPassOnce();

      expect(lamportsOf(destinationOf(coins))).toBe(9_950_000n);
      expect(lamportsOf(address(coins.depositAddress))).toBe(0n);
      expect(vm.tokenBalance(destinationOf(tokens), usdc)).toBe(1_990_000n);
      expect(vm.tokenBalance(vm.treasury, usdc)).toBe(10_000n);
      const transactions = await listTransactions();
      expect(transactions.map(({ digests }) => digests)).toHaveLength(2);
      expect(transactions.map(({ digests }) => digests)).toEqual(
        expect.arrayContaining([[coins.digest], [tokens.digest]]),
      );
      expect(transactions.map(({ status }) => status)).toEqual(['broadcast', 'broadcast']);
    });

    it('of a token from the newer program, as long as its hook names no program', async () => {
      const mint = vm.installExtendedMint(newerMint, HOOK_EXTENSION, Buffer.alloc(64));
      await vm.run([vm.createTokenAccount(vm.treasury, mint)]);
      const payment = await pay(NEWER_TOKEN, 2_000_000n);

      await sweeper.runPassOnce();

      expect(vm.tokenBalance(destinationOf(payment), mint)).toBe(1_990_000n);
    });

    it('in full when the treasury has no account for the token, and says so', async () => {
      vm.installExtendedMint(newerMint, HOOK_EXTENSION, Buffer.alloc(64));
      const payment = await pay(NEWER_TOKEN, 2_000_000n);

      await sweeper.runPassOnce();

      expect(vm.tokenBalance(destinationOf(payment), mintOf(NEWER_TOKEN))).toBe(2_000_000n);
      expect(logs).toContainEqual(
        expect.objectContaining({ level: 'warn', message: 'treasury_gets_no_fee' }),
      );
    });

    it('of many payments in one pass', async () => {
      const payments: PaymentEntity[] = [];
      for (let i = 0; i < 50; i += 1) payments.push(await pay(SOL, 10_000_000n));

      await sweeper.runPassOnce();

      expect(payments.map((payment) => lamportsOf(destinationOf(payment)))).toEqual(
        payments.map(() => 9_950_000n),
      );
    });
  });

  it('books exactly what its transactions cost', async () => {
    await pay(SOL, 10_000_000n);
    await pay(USDC, 2_000_000n);
    const before = lamportsOf(wallet);

    await sweeper.runPassOnce();

    const booked = (await listTransactions()).map(({ feeCap }) => BigInt(feeCap ?? 0));
    expect(before - lamportsOf(wallet)).toBe(booked.reduce((sum, cost) => sum + cost));
  });

  it('asks another node when one leaves out what a sweep costs', async () => {
    const other = await SolanaNode.start(vm);
    node.simulationChange = { fee: null };
    sweeper = createSweeper({}, [providerAt(node.url), providerAt(other.url, { name: 'other' })]);
    const payment = await pay(SOL, 10_000_000n);

    await sweeper.runPassOnce();
    await other.stop();

    expect(lamportsOf(destinationOf(payment))).toBe(9_950_000n);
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

    expect(lamportsOf(address(payment.depositAddress))).toBe(0n);
    expect(await listTransactions()).toMatchObject([
      { status: 'broadcast', feeCap: expect.stringMatching(/^5\d{3}$/) as string },
    ]);
  });

  it('asks the nodes nothing while there is nothing to do', async () => {
    await sweeper.runPassOnce();

    expect(node.calls).toEqual([]);
  });

  it('sends through every JSON-RPC node, with the key of each', async () => {
    const other = await SolanaNode.start(vm);
    const headers = { authorization: 'Bearer secret' };
    sweeper = createSweeper({}, [
      providerAt('http://127.0.0.1:9', { name: 'stream', transport: 'grpc' }),
      providerAt(node.url, { headers, transport: 'json-rpc' }),
      providerAt(other.url, { name: 'other' }),
    ]);
    await pay(SOL, 10_000_000n);

    await sweeper.runPassOnce();
    await other.stop();

    expect(node.sent.map((call) => call.headers.authorization)).toEqual(['Bearer secret']);
    expect(other.sent).toHaveLength(1);
    expect(await listStatuses()).toEqual(['broadcast']);
  });

  describe('counts a try against the payment', () => {
    const fundedDestination = (): Address => {
      const destination = randomAddress();
      vm.fundWallet(destination);
      return destination;
    };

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
      const payment = await pay(USDC, 2_000_000n, fundedDestination());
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
      const payment = await insertPayment(dataSource, {
        ...(await mintPayment(SOL, randomAddress())),
        asset: NEWER_TOKEN.id,
      });
      await recordTransfers(dataSource, payment, arrivalAt(payment, { amount: '2000000' }));

      await sweeper.runPassOnce();

      expect(await readBalance(payment)).toMatchObject({
        attempts: 1,
        lastError: 'The mint does not exist',
      });
    });

    it('whose token turned into one that its issuer controls', async () => {
      vm.installExtendedMint(newerMint, HOOK_EXTENSION, Buffer.alloc(64));
      const payment = await pay(NEWER_TOKEN, 2_000_000n);
      vm.installExtendedMint(newerMint, PAUSABLE_EXTENSION, Buffer.alloc(33));

      await sweeper.runPassOnce();

      expect(await readBalance(payment)).toMatchObject({
        attempts: 1,
        lastError: 'The issuer can pause the token',
      });
      expect(await listTransactions()).toEqual([]);
    });

    it('whose transaction failed on the chain', async () => {
      const payment = await pay(SOL, 10_000_000n);
      node.isCrowded = true;
      await sweeper.runPassOnce();
      const [sent] = await listTransactions();
      const err = { InstructionError: [2, { Custom: 1 }] };
      node.statuses.set(sent?.txHash ?? '', { slot: 1_001, err, confirmationStatus: 'confirmed' });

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
      const { attempts, lastError, nextAttemptAt } = await readBalance(payment);
      expect({ attempts, lastError }).toEqual({ attempts: 0, lastError: null });
      expect(nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());
      expect(await listTransactions()).toEqual([]);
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

    it('when the simulation fails for a reason that is not about the sweep', async () => {
      const payment = await pay(SOL, 10_000_000n);
      node.simulationChange = { err: 'ClusterMaintenance' };

      await sweeper.runPassOnce();

      await expectPostponed(payment);
    });

    it('when the fee does not cover a new account for the merchant', async () => {
      const prices: Readonly<Record<string, number>> = { SOL: 200, USDC: 1 };
      const source = (symbol: string) =>
        Promise.resolve({ priceUsd: prices[symbol] ?? 0, observedAtMs: Date.now() });
      sweeper = createSweeper({
        prices: new DualSourcePriceReader({ primary: source, secondary: source }),
      });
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

      for (const [signature, status] of node.statuses) {
        node.statuses.set(signature, { ...status, confirmationStatus: 'confirmed' });
      }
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
      expect(lamportsOf(destinationOf(payment))).toBe(9_950_000n);
    });

    it('that a crash kept from being sent', async () => {
      const payment = await pay(SOL, 10_000_000n);
      node.failMethods('sendTransaction');
      await sweeper.runPassOnce();
      expect(await listStatuses()).toEqual(['signed']);
      node.recover();

      await createSweeper().runPassOnce();

      expect(await listStatuses()).toEqual(['broadcast']);
      expect(lamportsOf(destinationOf(payment))).toBe(9_950_000n);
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
      expect(lamportsOf(destinationOf(payment))).toBe(9_950_000n);
      expect(await readBalance(payment)).toMatchObject({ attempts: 0 });
    });
  });

  describe('blames no payment', () => {
    it.each(['simulateTransaction', 'getBalance', 'getLatestBlockhash', 'getMultipleAccounts'])(
      'for nodes that cannot answer %s',
      async (method) => {
        const payment = await pay(USDC, 2_000_000n);
        node.failMethods(method);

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
      expect(lamportsOf(destinationOf(payment))).toBe(9_950_000n);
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

      await expect(sweeper.runPassOnce()).rejects.toThrow(`${wallet} cannot pay for the next sweep`);

      expect(await listStatuses()).toEqual(['broadcast']);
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
    await vi.waitFor(() => {
      expect(node.sent.length).toBeGreaterThan(0);
    });

    await sweeper.stop();

    const transactions = await listTransactions();
    expect(transactions.length).toBeLessThan(20);
    expect(transactions.map(({ status }) => status)).toEqual(transactions.map(() => 'broadcast'));
    await createSweeper().runPassOnce();
    expect(await listTransactions()).toHaveLength(20);
  });
});
