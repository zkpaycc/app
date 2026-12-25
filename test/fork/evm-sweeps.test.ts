import { OperatorTxEntity, PaymentEntity, UnsweptBalanceEntity } from '@app/db';
import { DualSourcePriceReader, type NetworkSweeper } from '@app/sweeper';
import { schemeConstants } from '@zkpay/sdk/evm';
import { ZKPAY_DEPOSIT_FACTORY_ABI } from '@zkpay/sdk/evm/sweep';
import {
  encodeFunctionData,
  getAddress,
  numberToHex,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FORK_TEST_ACCOUNTS, resolveSelectedForkProfiles } from './config.js';
import { EvmForkHarness, rawRpc, type RegisteredPaymentInfo } from './harness.js';

const AMOUNT = 100_000_000_000_000_000n;
const { operatorAddress, payerAddress } = FORK_TEST_ACCOUNTS;
/** Takes the money in a simulation, where gas is free, and uses up all gas in a real transaction. */
const GAS_BURNER: Hex = '0x3a600557005bfe';
const BROKEN_CONTRACT: Hex = '0xfe';
const CONTRACT_WALLET: Hex = '0x00';
/** Amsterdam charges far more for the first money that an address receives. */
const FORWARDS_FOR_50_NEW_WALLETS = { osaka: 1, amsterdam: 3 } as const;

describe.each(resolveSelectedForkProfiles())('sweeping an EVM network (%s)', (profile) => {
  let harness: EvmForkHarness;
  let sweeper: NetworkSweeper;
  let createdWallets = 0;

  beforeAll(async () => {
    harness = new EvmForkHarness(profile);
    await harness.start();
  });

  afterAll(async () => {
    await harness.stop();
  });

  beforeEach(async () => {
    await harness.resetCaseState();
    await rpc('anvil_setBalance', [operatorAddress, numberToHex(10n ** 20n)]);
    sweeper = harness.createEthSweeper();
  });

  const rpc = <T>(method: string, params: readonly unknown[]): Promise<T> =>
    rawRpc<T>(harness.ethUrl, method, params);

  function newWallet(): Address {
    createdWallets += 1;
    return getAddress(toHex(0xabc000 + createdWallets, { size: 20 }));
  }

  async function receive<const Wallets extends readonly Address[]>(
    ...destinations: Wallets
  ): Promise<{ -readonly [Index in keyof Wallets]: RegisteredPaymentInfo }> {
    const payments: RegisteredPaymentInfo[] = [];
    for (const destination of destinations) {
      payments.push(await harness.registerPayment({ destination, amount: AMOUNT, attachWebhook: false }));
    }
    const firstBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;
    await rpc('evm_setAutomine', [false]);
    for (const { depositAddress } of payments) {
      await rpc('eth_sendTransaction', [
        { from: payerAddress, to: depositAddress, value: numberToHex(AMOUNT), gas: '0x40000' },
      ]);
    }
    await harness.mineEmptyBlocks(harness.ethUrl, 1);
    await rpc('evm_setAutomine', [true]);
    await monitorFrom(firstBlock);
    return payments as { -readonly [Index in keyof Wallets]: RegisteredPaymentInfo };
  }

  function sweepAsStranger({ destination, digest }: RegisteredPaymentInfo): Promise<Hex> {
    const data = encodeFunctionData({
      abi: ZKPAY_DEPOSIT_FACTORY_ABI,
      functionName: 'sweep',
      args: [destination, `0x${digest}`, [zeroAddress]],
    });
    const { factory } = schemeConstants();
    return rpc('eth_sendTransaction', [{ from: payerAddress, to: factory, data, gas: '0x100000' }]);
  }

  async function monitorFrom(block: bigint): Promise<void> {
    await harness.forgetMonitorCursors();
    await harness.mineEmptyBlocks(harness.ethUrl, 1);
    const monitor = harness.createEthMonitor(block);
    await monitor.runOnce();
    await monitor.stop();
  }

  const listForwards = (): Promise<OperatorTxEntity[]> =>
    harness.dataSource.getRepository(OperatorTxEntity).find({ order: { createdAt: 'ASC' } });

  const listStatuses = async (): Promise<string[]> =>
    (await listForwards()).map(({ status }) => status);

  const listNonces = async (): Promise<number[]> =>
    (await listForwards()).map(({ nonce }) => Number(nonce));

  const balanceLeftOf = ({ digest }: RegisteredPaymentInfo): Promise<UnsweptBalanceEntity | null> =>
    harness.dataSource
      .getRepository(UnsweptBalanceEntity)
      .findOneBy({ digest: Buffer.from(digest, 'hex') });

  const holdingsOf = async (wallet: Address): Promise<bigint> =>
    BigInt(await rpc<Hex>('eth_getBalance', [wallet, 'latest']));

  it('forwards 50 payments in as few transactions as blocks have room for', async () => {
    const destinations = Array.from({ length: 50 }, newWallet);
    const firstBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;
    await receive(...destinations);

    for (let pass = 0; pass < 5; pass += 1) await sweeper.runPassOnce();
    await monitorFrom(firstBlock);

    const forwards = await listForwards();
    expect(forwards).toHaveLength(FORWARDS_FOR_50_NEW_WALLETS[profile]);
    for (const { txHash } of forwards) {
      const { gas } = await rpc<{ gas: Hex }>('eth_getTransactionByHash', [txHash]);
      expect(BigInt(gas)).toBeLessThan(10_000_000n);
    }
    const paid = await Promise.all(destinations.map(holdingsOf));
    expect(new Set(paid)).toEqual(new Set([(AMOUNT * 995n) / 1000n]));
    const payments = await harness.dataSource.getRepository(PaymentEntity).find();
    expect(payments.map(({ settlementStatus }) => settlementStatus)).toEqual(
      Array.from({ length: 50 }, () => 'forwarded'),
    );
  }, 120_000);

  it('does not let a destination that uses up all gas delay others', async () => {
    const hostile = newWallet();
    await rpc('anvil_setCode', [hostile, GAS_BURNER]);
    const [bad, first, second] = await receive(hostile, newWallet(), newWallet());

    await sweeper.runPassOnce();
    await sweeper.runPassOnce();

    expect(await holdingsOf(first.destination)).toBeGreaterThan(0n);
    expect(await holdingsOf(second.destination)).toBeGreaterThan(0n);
    expect(await holdingsOf(hostile)).toBe(0n);
    expect(await balanceLeftOf(bad)).toMatchObject({
      attempts: 1,
      operatorTxId: null,
    });
  });

  it('pays gas three times at most for a destination that only takes the money in a simulation', async () => {
    const hostile = newWallet();
    await rpc('anvil_setCode', [hostile, GAS_BURNER]);
    const [bad] = await receive(hostile);

    for (let pass = 0; pass < 10; pass += 1) {
      await harness.dataSource.query(
        'UPDATE unswept_balances SET next_attempt_at = now() WHERE next_attempt_at IS NOT NULL',
      );
      await sweeper.runPassOnce();
    }

    expect(await listForwards()).toHaveLength(3);
    expect(await balanceLeftOf(bad)).toMatchObject({ attempts: 3, nextAttemptAt: null });
  });

  it('does not let many payments to contracts delay one to a wallet', async () => {
    const contracts = Array.from({ length: 51 }, newWallet);
    await Promise.all(contracts.map((one) => rpc('anvil_setCode', [one, CONTRACT_WALLET])));
    await receive(...contracts);
    const [payment] = await receive(newWallet());

    await sweeper.runPassOnce();
    await sweeper.runPassOnce();

    expect(await holdingsOf(payment.destination)).toBeGreaterThan(0n);
  }, 120_000);

  it('counts a sweep that would fail without sending it, and sweeps the others', async () => {
    const [broken, healthy] = await receive(newWallet(), newWallet());
    await rpc('anvil_setCode', [broken.depositAddress, BROKEN_CONTRACT]);

    await sweeper.runPassOnce();
    await sweeper.runPassOnce();

    expect(await listStatuses()).toEqual(['included']);
    expect(await holdingsOf(healthy.destination)).toBeGreaterThan(0n);
    expect(await balanceLeftOf(broken)).toMatchObject({ attempts: 1, operatorTxId: null });
  });

  it('counts a sweep that needs more gas than a transaction may use', async () => {
    const [payment] = await receive(newWallet());
    harness.ethProxy.answer('eth_estimateGas', { result: numberToHex(16_777_217) });

    await sweeper.runPassOnce();

    expect(await balanceLeftOf(payment)).toMatchObject({
      attempts: 1,
      lastError: 'The sweep needs more gas than a transaction may use',
    });
    expect(await listForwards()).toEqual([]);
  });

  it('counts a sweep that was reverted when it was mined', async () => {
    const [payment] = await receive(newWallet());
    await rpc('evm_setAutomine', [false]);
    await sweeper.runPassOnce();
    await rpc('anvil_setCode', [payment.depositAddress, BROKEN_CONTRACT]);
    await harness.mineEmptyBlocks(harness.ethUrl, 1);

    await sweeper.runPassOnce();

    expect(await listStatuses()).toEqual(['reverted']);
    expect(await balanceLeftOf(payment)).toMatchObject({
      attempts: 1,
      lastError: 'The transaction was reverted',
    });
  });

  describe('looks at a payment again later', () => {
    const expectPostponed = async (payment: RegisteredPaymentInfo): Promise<void> => {
      const balance = await balanceLeftOf(payment);
      expect(balance).toMatchObject({ attempts: 0, lastError: null, operatorTxId: null });
      expect(balance?.nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());
      expect(await listForwards()).toEqual([]);
    };

    it('that somebody else has swept', async () => {
      const [payment] = await receive(newWallet());
      await sweepAsStranger(payment);

      await sweeper.runPassOnce();

      await expectPostponed(payment);
    });

    it('that a node cannot simulate', async () => {
      const [payment] = await receive(newWallet());
      const error = { code: -32601, message: 'the method is not available' };
      harness.ethProxy.answer('eth_estimateGas', { error });

      await sweeper.runPassOnce();

      await expectPostponed(payment);
    });
  });

  describe('compares its fee with the gas that a sweep uses', () => {
    let gasPriceThatTakesTheFee: bigint;

    beforeEach(async () => {
      await receive(newWallet());
      await sweeper.runPassOnce();
      const [forward] = await listForwards();
      const receipt = await rpc<{ gasUsed: Hex }>('eth_getTransactionReceipt', [forward?.txHash]);
      gasPriceThatTakesTheFee = AMOUNT / 200n / BigInt(receipt.gasUsed);

      const source = () => Promise.resolve({ priceUsd: 4_000, observedAtMs: Date.now() });
      sweeper = harness.createEthSweeper({
        margin: 1.5,
        prices: new DualSourcePriceReader({ primary: source, secondary: source }),
      });
    });

    it('sweeps when the fee covers it with the margin', async () => {
      const [payment] = await receive(newWallet());
      const gasPrice = (gasPriceThatTakesTheFee * 60n) / 100n;
      harness.ethProxy.answer('eth_gasPrice', { result: numberToHex(gasPrice) });

      await sweeper.runPassOnce();

      expect(await holdingsOf(payment.destination)).toBeGreaterThan(0n);
    });

    it('looks again later when the margin is missing', async () => {
      const [payment] = await receive(newWallet());
      const gasPrice = (gasPriceThatTakesTheFee * 75n) / 100n;
      harness.ethProxy.answer('eth_gasPrice', { result: numberToHex(gasPrice) });

      await sweeper.runPassOnce();

      expect(await holdingsOf(payment.destination)).toBe(0n);
      const balance = await balanceLeftOf(payment);
      expect(balance).toMatchObject({ attempts: 0, lastError: null, operatorTxId: null });
      expect(balance?.nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());
    });
  });

  it('takes a destination for a contract when no node can tell', async () => {
    await receive(newWallet(), newWallet());
    const error = { code: -32601, message: 'the method is not available' };
    harness.ethProxy.answer('eth_getCode', { error });

    await sweeper.runPassOnce();

    expect((await listForwards()).map(({ digests }) => digests.length)).toEqual([1]);
  });

  it('signs nothing more once it is told to stop', async () => {
    const [payment] = await receive(newWallet());
    harness.ethProxy.interrupt('eth_estimateGas', () => sweeper.stop());

    await sweeper.runPassOnce();

    expect(await listForwards()).toEqual([]);
    expect(await balanceLeftOf(payment)).toMatchObject({ attempts: 0, operatorTxId: null });
  });

  it.each([
    'eth_getTransactionCount',
    'eth_gasPrice',
    'eth_getBalance',
    'eth_estimateGas',
    'eth_getCode',
  ])('blames no payment when no node answers %s', async (method) => {
    const [payment] = await receive(newWallet());
    harness.ethProxy.failMethods(method);

    await expect(sweeper.runPassOnce()).rejects.toThrow('All RPC providers failed');

    expect(await balanceLeftOf(payment)).toMatchObject({
      attempts: 0,
      lastError: null,
    });
    expect(await listForwards()).toEqual([]);
  });

  it('blames no payment when its own wallet is empty', async () => {
    const [payment] = await receive(newWallet());
    await rpc('anvil_setBalance', [operatorAddress, '0x1']);

    await expect(sweeper.runPassOnce()).rejects.toThrow('cannot pay for the next sweep');

    expect(await balanceLeftOf(payment)).toMatchObject({ attempts: 0 });
    expect(await listForwards()).toEqual([]);
  });

  it('sends the same transaction again, and no other, until it knows that a node took it', async () => {
    const contract = newWallet();
    await rpc('anvil_setCode', [contract, CONTRACT_WALLET]);
    await receive(newWallet(), contract);
    harness.ethProxy.failMethods('eth_sendRawTransaction');
    await sweeper.runPassOnce();
    const [signed] = await listForwards();
    expect(await listStatuses()).toEqual(['signed']);

    harness.ethProxy.resetFaults();
    await sweeper.runPassOnce();
    expect(await listForwards()).toMatchObject([{ txHash: signed?.txHash, status: 'broadcast' }]);

    await sweeper.runPassOnce();
    expect(await listStatuses()).toEqual(['included', 'broadcast']);
  });

  it('sends a forward again that a reorg removed, before it uses the nonce for another', async () => {
    const [first] = await receive(newWallet());
    await sweeper.runPassOnce();
    await sweeper.runPassOnce();
    expect(await listStatuses()).toEqual(['included']);

    await rpc('anvil_rollback', [1]);
    expect(await holdingsOf(first.destination)).toBe(0n);
    const [second] = await receive(newWallet());
    await sweeper.runPassOnce();
    expect(await holdingsOf(first.destination)).toBeGreaterThan(0n);

    await sweeper.runPassOnce();
    expect(await holdingsOf(second.destination)).toBeGreaterThan(0n);
    const [removed, next] = await listNonces();
    expect(next).toBe((removed ?? 0) + 1);
  });

  it('sweeps with another nonce once a transaction of somebody else has the first for good', async () => {
    await receive(newWallet());
    harness.ethProxy.failMethods('eth_sendRawTransaction');
    await sweeper.runPassOnce();
    harness.ethProxy.resetFaults();
    await rpc('eth_sendTransaction', [{ from: operatorAddress, to: payerAddress, value: '0x1' }]);
    await sweeper.runPassOnce();
    expect(await listStatuses()).toEqual(['signed']);

    await harness.mineEmptyBlocks(harness.ethUrl, 1);
    await sweeper.runPassOnce();
    await sweeper.runPassOnce();

    expect(await listStatuses()).toEqual(['expired', 'included']);
    const [taken, next] = await listNonces();
    expect(next).toBe((taken ?? 0) + 1);
  });

  it('starts over at a nonce that is left without a transaction', async () => {
    const riskyWallet = newWallet();
    await rpc('anvil_setCode', [riskyWallet, GAS_BURNER]);
    await receive(newWallet(), riskyWallet);
    await rpc('evm_setAutomine', [false]);
    await sweeper.runPassOnce();
    const [first] = await listForwards();
    const [nonce = 0] = await listNonces();
    await rpc('anvil_dropTransaction', [first?.txHash]);
    await rpc('anvil_setBalance', [operatorAddress, '0x1']);
    await expect(sweeper.runPassOnce()).rejects.toThrow('The nodes refused');
    await rpc('anvil_setBalance', [operatorAddress, numberToHex(10n ** 20n)]);

    await sweeper.runPassOnce();

    expect(await listStatuses()).toEqual(['expired', 'expired', 'broadcast']);
    expect(await listNonces()).toEqual([nonce, nonce + 1, nonce]);
  });

  it('sweeps a deposit once, however many sweepers there are', async () => {
    await receive(newWallet());
    const others = Array.from({ length: 4 }, (_, index) =>
      harness.createEthSweeper({ leaseHolder: `sweeper-${String(index)}` }),
    );

    await Promise.all([sweeper, ...others].map((one) => one.runPassOnce()));

    expect(await listForwards()).toHaveLength(1);
  });
});
