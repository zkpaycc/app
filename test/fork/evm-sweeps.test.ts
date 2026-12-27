import { PaymentEntity } from '@app/db';
import { createLogger } from '@app/domain';
import { DailyGasCap } from '@app/signing';
import { DualSourcePriceReader, type NetworkSweeper } from '@app/sweeper';
import { schemeConstants } from '@zkpay/sdk/evm';
import { ZKPAY_DEPOSIT_FACTORY_ABI } from '@zkpay/sdk/evm/sweep';
import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  numberToHex,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FORK_TEST_ACCOUNTS, resolveSelectedForkProfiles } from './config.js';
import { useForkHarness, type RegisteredPayment } from './harness.js';

const AMOUNT = 100_000_000_000_000_000n;
const GWEI = 1_000_000_000n;
const { operatorAddress, payerAddress } = FORK_TEST_ACCOUNTS;
/** Takes the money in a simulation, where gas is free, and uses up all gas in a real transaction. */
const GAS_BURNER: Hex = '0x3a600557005bfe';
/** Refuses the money when it gets less gas than a million, which no estimate of a sweep shows. */
const WANTS_MUCH_GAS: Hex = '0x620f42405a10600a57005b5f5ffd';
/** Counts down in a loop that uses 8.7 million gas, so that its sweep shares no transaction. */
const USES_MUCH_GAS: Hex = '0x62051b175b600190038060045700';
const BROKEN_CONTRACT: Hex = '0xfe';
const PLENTY = 10n ** 20n;
const UNKNOWN_METHOD = { error: { code: -32601, message: 'the method is not available' } };
/** Default batch size is 20 (so 50 payments take 3 batches on both Osaka and Amsterdam). */
const FORWARDS_FOR_50_NEW_WALLETS = { osaka: 3, amsterdam: 3 } as const;

describe.each(resolveSelectedForkProfiles())('sweeping an EVM network (%s)', (profile) => {
  const harness = useForkHarness(profile);
  const { ethereum } = harness;
  let sweeper: NetworkSweeper;
  let logs: unknown[];
  let createdWallets = 0;

  beforeEach(async () => {
    await setGasMoney(PLENTY);
    logs = [];
    sweeper = harness.createSweeper({
      logger: createLogger('fork-test', { sink: (line) => logs.push(JSON.parse(line)) }),
    });
  });

  const setGasMoney = (amount: bigint): Promise<unknown> =>
    ethereum.rpc('anvil_setBalance', [operatorAddress, numberToHex(amount)]);

  function newWallet(): Address {
    createdWallets += 1;
    return getAddress(toHex(0xabc000 + createdWallets, { size: 20 }));
  }

  async function newContract(code: Hex): Promise<Address> {
    const contract = newWallet();
    await ethereum.rpc('anvil_setCode', [contract, code]);
    return contract;
  }

  const newContracts = (count: number, code: Hex): Promise<Address[]> =>
    Promise.all(Array.from({ length: count }, () => newContract(code)));

  async function receive<const Wallets extends readonly Address[]>(
    ...destinations: Wallets
  ): Promise<{ -readonly [Index in keyof Wallets]: RegisteredPayment }> {
    const firstBlock = await ethereum.nextBlockNumber();
    const payments: RegisteredPayment[] = [];
    for (const destination of destinations) {
      const terms = { destination, amount: AMOUNT, attachWebhook: false };
      const payment = await harness.registerPayment(terms);
      await ethereum.pay(payment.depositAddress, AMOUNT);
      payments.push(payment);
    }
    await harness.recordBlocksFrom(firstBlock);
    return payments as { -readonly [Index in keyof Wallets]: RegisteredPayment };
  }

  function sweepAsStranger({ destination, digest }: RegisteredPayment): Promise<unknown> {
    const { factory } = schemeConstants();
    const data = encodeFunctionData({
      abi: ZKPAY_DEPOSIT_FACTORY_ABI,
      functionName: 'sweep',
      args: [destination, toHex(digest), [zeroAddress]],
    });
    return ethereum.send({ to: factory as Address, data });
  }

  const listStatuses = async (): Promise<string[]> =>
    (await harness.listForwards()).map(({ status }) => status);

  const listNonces = async (): Promise<number[]> =>
    (await harness.listForwards()).map(({ nonce }) => Number(nonce));

  async function runPassWhenDue(): Promise<void> {
    await harness.dataSource.query(
      'UPDATE unswept_balances SET next_attempt_at = now() WHERE next_attempt_at IS NOT NULL',
    );
    await sweeper.runPassOnce();
  }

  const setAttempts = (attempts: number): Promise<unknown> =>
    harness.dataSource.query('UPDATE unswept_balances SET attempts = $1', [attempts]);

  async function expectPostponed(payment: RegisteredPayment, attempts = 0): Promise<void> {
    const balance = await harness.findUnswept(payment);
    expect(balance).toMatchObject({ attempts, lastError: null, operatorTxId: null });
    expect(balance?.nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());
  }

  async function readGasLimits(txHash: string): Promise<bigint[]> {
    const { input } = await ethereum.rpc<{ input: Hex }>('eth_getTransactionByHash', [txHash]);
    const call = decodeFunctionData({ abi: ZKPAY_DEPOSIT_FACTORY_ABI, data: input });
    return call.functionName === 'sweepMany' ? call.args[0].map(({ gasLimit }) => gasLimit) : [];
  }

  async function readGasOfEachSweep(txHash: string): Promise<bigint[]> {
    const { calls } = await ethereum.rpc<{ calls: readonly { gas: Hex }[] }>(
      'debug_traceTransaction',
      [txHash, { tracer: 'callTracer' }],
    );
    return calls.map(({ gas }) => BigInt(gas));
  }

  it('forwards 50 payments in as few transactions as blocks have room for', async () => {
    // Without coins, each estimate would hold the gas that opens the treasury's account.
    await ethereum.rpc('anvil_setBalance', [schemeConstants().treasury, '0x1']);
    const destinations = Array.from({ length: 50 }, newWallet);
    const firstBlock = await ethereum.nextBlockNumber();
    await receive(...destinations);

    for (let pass = 0; pass < 5; pass += 1) await sweeper.runPassOnce();
    await harness.recordBlocksFrom(firstBlock);

    const forwards = await harness.listForwards();
    expect(forwards).toHaveLength(FORWARDS_FOR_50_NEW_WALLETS[profile]);
    for (const { txHash } of forwards) {
      const { gas } = await ethereum.rpc<{ gas: Hex }>('eth_getTransactionByHash', [txHash]);
      expect(BigInt(gas)).toBeLessThan(11_000_000n);
    }
    const paid = await Promise.all(destinations.map((wallet) => ethereum.readBalance(wallet)));
    expect(new Set(paid)).toEqual(new Set([(AMOUNT * 995n) / 1000n]));
    const payments = await harness.dataSource.getRepository(PaymentEntity).find();
    expect(payments.map(({ settlementStatus }) => settlementStatus)).toEqual(
      Array.from({ length: 50 }, () => 'forwarded'),
    );
  }, 120_000);

  it.each([1, 8])(
    'gives a sweep all of its gas behind %i destinations that use up theirs',
    async (count) => {
      const hostile = await receive(...(await newContracts(count, GAS_BURNER)));
      const [payment] = await receive(newWallet());

      await sweeper.runPassOnce();
      await sweeper.runPassOnce();

      const forwards = await harness.listForwards();
      expect(forwards).toMatchObject([{ status: 'included' }]);
      const [txHash = ''] = forwards.map((forward) => forward.txHash);
      const limits = await readGasLimits(txHash);
      expect(limits).toHaveLength(count + 1);
      expect(await readGasOfEachSweep(txHash)).toEqual(limits);
      expect(await ethereum.readBalance(payment.destination)).toBe((AMOUNT * 995n) / 1000n);
      for (const burned of hostile) {
        expect(await harness.findUnswept(burned)).toMatchObject({ attempts: 1, operatorTxId: null });
      }
    },
  );

  it('pays a wallet with the second transaction, however many large sweeps were there first', async () => {
    const large = await receive(...(await newContracts(3, USES_MUCH_GAS)));
    const [payment] = await receive(newWallet());

    await sweeper.runPassOnce();
    expect(await ethereum.readBalance(payment.destination)).toBe(0n);
    await sweeper.runPassOnce();
    expect(await ethereum.readBalance(payment.destination)).toBeGreaterThan(0n);

    for (let pass = 0; pass < 2; pass += 1) await sweeper.runPassOnce();
    for (const { destination } of large) {
      expect(await ethereum.readBalance(destination)).toBeGreaterThan(0n);
    }
  });

  it('pays gas three times at most for a destination that only takes the money in a simulation', async () => {
    const hostile = await newContract(GAS_BURNER);
    const [bad] = await receive(hostile);

    for (let pass = 0; pass < 10; pass += 1) await runPassWhenDue();

    expect(await harness.listForwards()).toHaveLength(3);
    expect(await harness.findUnswept(bad)).toMatchObject({ attempts: 3, nextAttemptAt: null });
  });

  it('gives a contract the gas that it wants once it refused the money for lack of it', async () => {
    const [payment] = await receive(await newContract(WANTS_MUCH_GAS));
    await sweeper.runPassOnce();
    await sweeper.runPassOnce();
    expect(await harness.findUnswept(payment)).toMatchObject({
      attempts: 1,
      lastError: 'The destination refused the payout',
    });

    await runPassWhenDue();

    expect(await ethereum.readBalance(payment.destination)).toBe((AMOUNT * 995n) / 1000n);
  });

  describe('a sweep for which a node estimates a million gas', () => {
    /** With a quarter more gas than that, at twice the gas price and the tip. */
    const MOST_IT_COSTS = 1_269_841n * 5n * GWEI;
    const LIMITS: [string, (amount: bigint) => unknown, string][] = [
      ['the wallet holds', setGasMoney, 'cannot pay for the next sweep'],
      ['the daily cap allows', setDailyCap, 'today'],
    ];

    beforeEach(() => {
      ethereum.proxy.answer('eth_estimateGas', { result: numberToHex(1_000_000) });
      ethereum.proxy.answer('eth_gasPrice', { result: numberToHex(2n * GWEI) });
      ethereum.proxy.answer('eth_maxPriorityFeePerGas', { result: numberToHex(GWEI) });
    });

    it.each(LIMITS)('is signed when %s exactly what it can cost', async (_, allow) => {
      const [payment] = await receive(newWallet());
      await allow(MOST_IT_COSTS);

      await sweeper.runPassOnce();

      expect(await ethereum.readBalance(payment.destination)).toBeGreaterThan(0n);
    });

    it.each(LIMITS)('is not signed when %s less, and is no failed try', async (_, allow, reason) => {
      const [payment] = await receive(newWallet());
      await allow(MOST_IT_COSTS - 1n);

      await expect(sweeper.runPassOnce()).rejects.toThrow(reason);

      expect(await harness.findUnswept(payment)).toMatchObject({ attempts: 0 });
      expect(await harness.listForwards()).toEqual([]);
    });
  });

  function setDailyCap(cap: bigint): void {
    const dailyGasCap = new DailyGasCap({
      caps: { [ethereum.network]: cap },
      readSpent: () => Promise.resolve(0n),
    });
    sweeper = harness.createSweeper({ signing: harness.createSigning({ dailyGasCap }) });
  }

  it('counts a sweep that would fail without sending it, and sweeps the others', async () => {
    const [broken, healthy] = await receive(newWallet(), newWallet());
    await ethereum.rpc('anvil_setCode', [broken.depositAddress, BROKEN_CONTRACT]);

    await sweeper.runPassOnce();
    await sweeper.runPassOnce();

    expect(await listStatuses()).toEqual(['included']);
    expect(await ethereum.readBalance(healthy.destination)).toBeGreaterThan(0n);
    expect(await harness.findUnswept(broken)).toMatchObject({ attempts: 1, operatorTxId: null });
  });

  it('counts a sweep that needs more gas than a transaction may use', async () => {
    const [payment] = await receive(newWallet());
    ethereum.proxy.answer('eth_estimateGas', { result: numberToHex(16_777_217) });

    await sweeper.runPassOnce();

    expect(await harness.findUnswept(payment)).toMatchObject({
      attempts: 1,
      lastError: 'The sweep needs more gas than a transaction may use',
    });
    expect(await harness.listForwards()).toEqual([]);
  });

  it('counts a sweep that was reverted when it was mined', async () => {
    const [payment] = await receive(newWallet());
    await ethereum.rpc('evm_setAutomine', [false]);
    await sweeper.runPassOnce();
    await ethereum.rpc('anvil_setCode', [payment.depositAddress, BROKEN_CONTRACT]);
    await ethereum.mineBlock();

    await sweeper.runPassOnce();

    expect(await listStatuses()).toEqual(['reverted']);
    expect(await harness.findUnswept(payment)).toMatchObject({
      attempts: 1,
      lastError: 'The transaction was reverted',
    });
  });

  describe('looks at a payment again later', () => {
    afterEach(async () => {
      expect(await harness.listForwards()).toEqual([]);
    });

    it('that somebody else has swept', async () => {
      const [payment] = await receive(newWallet());
      await sweepAsStranger(payment);

      await sweeper.runPassOnce();

      await expectPostponed(payment);
    });

    it('that no node can estimate the gas for', async () => {
      const [payment] = await receive(newWallet());
      ethereum.proxy.answer('eth_estimateGas', UNKNOWN_METHOD);

      await sweeper.runPassOnce();

      await expectPostponed(payment);
      expect(logs).toMatchObject([
        {
          level: 'warn',
          message: 'sweep_not_simulated',
          digest: payment.digest.toString('hex'),
          error: { message: expect.stringContaining('No node answers eth_estimateGas') as string },
        },
      ]);
    });
  });

  describe('sweeps the others when no node', () => {
    const isAbout = (
      { digest, depositAddress, destination }: RegisteredPayment,
      params: readonly unknown[],
    ): boolean => {
      const asked = JSON.stringify(params).toLowerCase();
      return [digest.toString('hex'), depositAddress, destination].some((part) =>
        asked.includes(part.toLowerCase()),
      );
    };

    function answerFor(
      payments: readonly RegisteredPayment[],
      method: string,
      answer: () => { readonly result: unknown },
    ): void {
      ethereum.proxy.answer(method, (params, ask) =>
        payments.some((payment) => isAbout(payment, params)) ? answer() : ask(),
      );
    }

    const breakDown = (): never => {
      throw new Error('internal error');
    };

    it.each([
      ['can simulate one', 'eth_estimateGas', breakDown],
      ['knows what one deposit holds', 'eth_getBalance', () => ({ result: '0x' })],
    ])('%s', async (_, method, answer) => {
      const [unclear, first, last] = await receive(newWallet(), newWallet(), newWallet());
      answerFor([unclear], method, answer);

      await sweeper.runPassOnce();

      expect(await ethereum.readBalance(first.destination)).toBeGreaterThan(0n);
      expect(await ethereum.readBalance(last.destination)).toBeGreaterThan(0n);
      await expectPostponed(unclear);
    });

    it('can simulate the 24 before them', async () => {
      const unclear = await receive(...Array.from({ length: 24 }, newWallet));
      const [payment] = await receive(newWallet());
      answerFor(unclear, 'eth_estimateGas', breakDown);

      await sweeper.runPassOnce();

      expect(await ethereum.readBalance(payment.destination)).toBeGreaterThan(0n);
    });
  });

  describe('compares its fee with the gas that a sweep uses', () => {
    let gasPriceThatTakesTheFee: bigint;

    beforeEach(async () => {
      await receive(newWallet());
      await sweeper.runPassOnce();
      const [forward] = await harness.listForwards();
      const { gasUsed } = await ethereum.rpc<{ gasUsed: Hex }>('eth_getTransactionReceipt', [
        forward?.txHash,
      ]);
      gasPriceThatTakesTheFee = AMOUNT / 200n / BigInt(gasUsed);

      const source = () => Promise.resolve({ priceUsd: 4_000, observedAtMs: Date.now() });
      sweeper = harness.createSweeper({
        margin: 1.5,
        prices: new DualSourcePriceReader({ primary: source, secondary: source }),
      });
    });

    const setGasPrice = (gasPrice: bigint): void => {
      ethereum.proxy.answer('eth_gasPrice', { result: numberToHex(gasPrice) });
    };

    it.each([
      ['at the first try', 0],
      ['after a failed try', 1],
    ])('sweeps %s when the fee covers it with the margin', async (_, attempts) => {
      const [payment] = await receive(newWallet());
      await setAttempts(attempts);
      setGasPrice((gasPriceThatTakesTheFee * 60n) / 100n);

      await sweeper.runPassOnce();

      expect(await ethereum.readBalance(payment.destination)).toBeGreaterThan(0n);
    });

    it('looks again later when the margin is missing', async () => {
      const [payment] = await receive(newWallet());
      setGasPrice((gasPriceThatTakesTheFee * 75n) / 100n);

      await sweeper.runPassOnce();

      expect(await ethereum.readBalance(payment.destination)).toBe(0n);
      await expectPostponed(payment);
    });

    it('looks again later when the fee does not cover the gas that a contract wants', async () => {
      const [payment] = await receive(await newContract(WANTS_MUCH_GAS));
      await setAttempts(1);
      setGasPrice((gasPriceThatTakesTheFee * 60n) / 100n);

      await sweeper.runPassOnce();

      expect(await ethereum.readBalance(payment.destination)).toBe(0n);
      await expectPostponed(payment, 1);
    });

    it('puts no payment off while gas costs more than we ever pay', async () => {
      const [payment] = await receive(newWallet());
      setGasPrice(501n * GWEI);

      await expect(sweeper.runPassOnce()).rejects.toThrow('more than we pay');

      const balance = await harness.findUnswept(payment);
      expect(balance?.nextAttemptAt?.getTime()).toBeLessThanOrEqual(Date.now());
    });
  });

  it('signs nothing more once it is told to stop', async () => {
    const [payment] = await receive(newWallet());
    ethereum.proxy.beforeAnswering('eth_estimateGas', () => sweeper.stop());

    await sweeper.runPassOnce();

    expect(await harness.listForwards()).toEqual([]);
    expect(await harness.findUnswept(payment)).toMatchObject({ attempts: 0, operatorTxId: null });
  });

  it.each(['eth_getTransactionCount', 'eth_gasPrice', 'eth_getBalance'])(
    'blames no payment when no node answers %s',
    async (method) => {
      const [payment] = await receive(newWallet());
      ethereum.proxy.fail(method);

      await expect(sweeper.runPassOnce()).rejects.toThrow('All RPC providers failed');

      expect(await harness.findUnswept(payment)).toMatchObject({ attempts: 0, lastError: null });
      expect(await harness.listForwards()).toEqual([]);
    },
  );

  it('sends the same transaction again, and no other, until it knows that a node took it', async () => {
    await receive(newWallet());
    ethereum.proxy.fail('eth_sendRawTransaction');
    await sweeper.runPassOnce();
    const [signed] = await harness.listForwards();
    expect(await listStatuses()).toEqual(['signed']);

    ethereum.proxy.resetFaults();
    await receive(newWallet());
    await sweeper.runPassOnce();
    expect(await harness.listForwards()).toMatchObject([
      { txHash: signed?.txHash, status: 'broadcast' },
    ]);

    await sweeper.runPassOnce();
    expect(await listStatuses()).toEqual(['included', 'broadcast']);
  });

  it('sends a forward again that a reorg removed, before it uses the nonce for another', async () => {
    const [first] = await receive(newWallet());
    await sweeper.runPassOnce();
    await sweeper.runPassOnce();
    expect(await listStatuses()).toEqual(['included']);

    await ethereum.rpc('anvil_rollback', [1]);
    expect(await ethereum.readBalance(first.destination)).toBe(0n);
    const [second] = await receive(newWallet());
    await sweeper.runPassOnce();
    expect(await listStatuses()).toEqual(['signed']);
    await sweeper.runPassOnce();
    expect(await ethereum.readBalance(first.destination)).toBeGreaterThan(0n);

    await sweeper.runPassOnce();
    expect(await ethereum.readBalance(second.destination)).toBeGreaterThan(0n);
    const [removed, next] = await listNonces();
    expect(next).toBe((removed ?? 0) + 1);
  });

  it('sweeps with another nonce once a transaction of somebody else has the first for good', async () => {
    await receive(newWallet());
    ethereum.proxy.fail('eth_sendRawTransaction');
    await sweeper.runPassOnce();
    ethereum.proxy.resetFaults();
    const foreign = { from: operatorAddress, to: payerAddress, value: '0x1' };
    await ethereum.rpc('eth_sendTransaction', [foreign]);
    await sweeper.runPassOnce();
    expect(await listStatuses()).toEqual(['signed']);

    await ethereum.mineBlock();
    await sweeper.runPassOnce();
    await sweeper.runPassOnce();

    expect(await listStatuses()).toEqual(['expired', 'included']);
    const [taken, next] = await listNonces();
    expect(next).toBe((taken ?? 0) + 1);
  });

  it('sweeps a deposit once, however many sweepers there are', async () => {
    await receive(newWallet());
    const others = Array.from({ length: 4 }, (_, index) =>
      harness.createSweeper({ leaseHolder: `sweeper-${String(index)}` }),
    );

    await Promise.all([sweeper, ...others].map((one) => one.runPassOnce()));

    expect(await harness.listForwards()).toHaveLength(1);
  });
});
