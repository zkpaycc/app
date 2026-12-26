import { PaymentEntity } from '@app/db';
import { createLogger } from '@app/domain';
import { DailyGasCap } from '@app/signing';
import { DualSourcePriceReader, type NetworkSweeper } from '@app/sweeper';
import { schemeConstants } from '@zkpay/sdk/evm';
import { ZKPAY_DEPOSIT_FACTORY_ABI } from '@zkpay/sdk/evm/sweep';
import {
  encodeFunctionData,
  getAddress,
  numberToHex,
  parseGwei,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FORK_TEST_ACCOUNTS, resolveSelectedForkProfiles } from './config.js';
import { useForkHarness, type RegisteredPayment } from './harness.js';

const AMOUNT = 100_000_000_000_000_000n;
const { operatorAddress, payerAddress } = FORK_TEST_ACCOUNTS;
/** Takes the money in a simulation, where gas is free, and uses up all gas in a real transaction. */
const GAS_BURNER: Hex = '0x3a600557005bfe';
const BROKEN_CONTRACT: Hex = '0xfe';
const CONTRACT_WALLET: Hex = '0x00';
const PLENTY = 10n ** 20n;
const UNKNOWN_METHOD = { error: { code: -32601, message: 'the method is not available' } };
/** Amsterdam charges far more for the first money that an address receives. */
const FORWARDS_FOR_50_NEW_WALLETS = { osaka: 1, amsterdam: 3 } as const;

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

  async function expectPostponed(payment: RegisteredPayment): Promise<void> {
    const balance = await harness.findUnswept(payment);
    expect(balance).toMatchObject({ attempts: 0, lastError: null, operatorTxId: null });
    expect(balance?.nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());
  }

  it('forwards 50 payments in as few transactions as blocks have room for', async () => {
    const destinations = Array.from({ length: 50 }, newWallet);
    const firstBlock = await ethereum.nextBlockNumber();
    await receive(...destinations);

    for (let pass = 0; pass < 5; pass += 1) await sweeper.runPassOnce();
    await harness.recordBlocksFrom(firstBlock);

    const forwards = await harness.listForwards();
    expect(forwards).toHaveLength(FORWARDS_FOR_50_NEW_WALLETS[profile]);
    for (const { txHash } of forwards) {
      const { gas } = await ethereum.rpc<{ gas: Hex }>('eth_getTransactionByHash', [txHash]);
      expect(BigInt(gas)).toBeLessThan(10_000_000n);
    }
    const paid = await Promise.all(destinations.map((wallet) => ethereum.readBalance(wallet)));
    expect(new Set(paid)).toEqual(new Set([(AMOUNT * 995n) / 1000n]));
    const payments = await harness.dataSource.getRepository(PaymentEntity).find();
    expect(payments.map(({ settlementStatus }) => settlementStatus)).toEqual(
      Array.from({ length: 50 }, () => 'forwarded'),
    );
  }, 120_000);

  it('does not let a destination that uses up all gas delay others', async () => {
    const hostile = await newContract(GAS_BURNER);
    const [bad, first, second] = await receive(hostile, newWallet(), newWallet());

    await sweeper.runPassOnce();
    await sweeper.runPassOnce();

    expect(await ethereum.readBalance(first.destination)).toBeGreaterThan(0n);
    expect(await ethereum.readBalance(second.destination)).toBeGreaterThan(0n);
    expect(await ethereum.readBalance(hostile)).toBe(0n);
    expect(await harness.findUnswept(bad)).toMatchObject({ attempts: 1, operatorTxId: null });
  });

  it('pays gas three times at most for a destination that only takes the money in a simulation', async () => {
    const hostile = await newContract(GAS_BURNER);
    const [bad] = await receive(hostile);

    for (let pass = 0; pass < 10; pass += 1) {
      await harness.dataSource.query(
        'UPDATE unswept_balances SET next_attempt_at = now() WHERE next_attempt_at IS NOT NULL',
      );
      await sweeper.runPassOnce();
    }

    expect(await harness.listForwards()).toHaveLength(3);
    expect(await harness.findUnswept(bad)).toMatchObject({ attempts: 3, nextAttemptAt: null });
  });

  it('does not let many payments to contracts delay one to a wallet', async () => {
    const contracts = Array.from({ length: 51 }, () => newContract(CONTRACT_WALLET));
    await receive(...(await Promise.all(contracts)));
    const [payment] = await receive(newWallet());

    await sweeper.runPassOnce();
    await sweeper.runPassOnce();

    expect(await ethereum.readBalance(payment.destination)).toBeGreaterThan(0n);
  }, 120_000);

  describe('sends one transaction for each of seven contracts next to the one for the wallets', () => {
    let destinations: Address[];

    beforeEach(async () => {
      ethereum.proxy.answer('eth_gasPrice', { result: numberToHex(parseGwei('1')) });
      destinations = await receiveForNewOnes();
      await sweeper.runPassOnce();
    });

    async function receiveForNewOnes(): Promise<Address[]> {
      const contracts = Array.from({ length: 7 }, () => newContract(CONTRACT_WALLET));
      const created = [...(await Promise.all(contracts)), newWallet(), newWallet()];
      await receive(...created);
      return created;
    }

    async function expectAllPaid(wallets: readonly Address[]): Promise<void> {
      const paid = await Promise.all(wallets.map((wallet) => ethereum.readBalance(wallet)));
      expect(new Set(paid)).toEqual(new Set([(AMOUNT * 995n) / 1000n]));
    }

    it('in one pass, and settles them all in the next', async () => {
      await expectAllPaid(destinations);
      const [first = 0] = await listNonces();
      expect(await listNonces()).toEqual(Array.from({ length: 8 }, (_, index) => first + index));

      await sweeper.runPassOnce();
      expect(await listStatuses()).toEqual(Array.from({ length: 8 }, () => 'included'));
    });

    it('and each one again, once its turn comes, that the nodes had no room for', async () => {
      await sweeper.runPassOnce();
      const others = await receiveForNewOnes();
      await ethereum.rpc('evm_setAutomine', [false]);
      await sweeper.runPassOnce();
      const [, ...dropped] = (await harness.listForwards()).slice(8);
      for (const { txHash } of dropped) await ethereum.rpc('anvil_dropTransaction', [txHash]);

      for (let block = 0; block < 8; block += 1) {
        await ethereum.rpc('evm_mine');
        await sweeper.runPassOnce();
      }

      expect(dropped).toHaveLength(7);
      expect(await listStatuses()).toEqual(Array.from({ length: 16 }, () => 'included'));
      await expectAllPaid(others);
    });

    it.each<[string, string, (budget: bigint) => unknown]>([
      ['its wallet can pay for', 'cannot pay for the next sweep', setGasMoney],
      ['the daily cap has room for', 'today', setDailyCap],
    ])('but no more than %s', async (_, reason, allow) => {
      const costs = (await harness.listForwards()).map(({ feeCap }) => BigInt(feeCap));
      const [shared = 0n, single = 0n] = costs;
      await sweeper.runPassOnce();
      await receiveForNewOnes();
      await allow(shared + (single * 5n) / 2n);

      await expect(sweeper.runPassOnce()).rejects.toThrow(reason);

      expect(await harness.listForwards()).toHaveLength(8 + 3);
    });

    function setDailyCap(cap: bigint): void {
      const dailyGasCap = new DailyGasCap({
        caps: { [ethereum.network]: cap },
        readSpent: () => Promise.resolve(0n),
      });
      sweeper = harness.createSweeper({ signing: harness.createSigning({ dailyGasCap }) });
    }
  });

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

    it.each(['eth_estimateGas', 'eth_getCode'])('that no node answers %s for', async (method) => {
      const [payment] = await receive(newWallet());
      ethereum.proxy.answer(method, UNKNOWN_METHOD);

      await sweeper.runPassOnce();

      await expectPostponed(payment);
      expect(logs).toMatchObject([
        {
          level: 'warn',
          message: 'sweep_not_simulated',
          digest: payment.digest.toString('hex'),
          error: { message: expect.stringContaining(`No node answers ${method}`) as string },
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

    it('sweeps when the fee covers it with the margin', async () => {
      const [payment] = await receive(newWallet());
      const gasPrice = (gasPriceThatTakesTheFee * 60n) / 100n;
      ethereum.proxy.answer('eth_gasPrice', { result: numberToHex(gasPrice) });

      await sweeper.runPassOnce();

      expect(await ethereum.readBalance(payment.destination)).toBeGreaterThan(0n);
    });

    it('looks again later when the margin is missing', async () => {
      const [payment] = await receive(newWallet());
      const gasPrice = (gasPriceThatTakesTheFee * 75n) / 100n;
      ethereum.proxy.answer('eth_gasPrice', { result: numberToHex(gasPrice) });

      await sweeper.runPassOnce();

      expect(await ethereum.readBalance(payment.destination)).toBe(0n);
      await expectPostponed(payment);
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

  it('blames no payment when its own wallet is empty', async () => {
    const [payment] = await receive(newWallet());
    await setGasMoney(1n);

    await expect(sweeper.runPassOnce()).rejects.toThrow('cannot pay for the next sweep');

    expect(await harness.findUnswept(payment)).toMatchObject({ attempts: 0 });
    expect(await harness.listForwards()).toEqual([]);
  });

  it('sends the same transaction again, and no other, until it knows that a node took it', async () => {
    await receive(newWallet(), await newContract(CONTRACT_WALLET));
    ethereum.proxy.fail('eth_sendRawTransaction');
    await sweeper.runPassOnce();
    const [signed] = await harness.listForwards();
    expect(await listStatuses()).toEqual(['signed']);

    ethereum.proxy.resetFaults();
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

  it('starts over at a nonce that is left without a transaction', async () => {
    await receive(newWallet(), await newContract(GAS_BURNER));
    await ethereum.rpc('evm_setAutomine', [false]);
    await sweeper.runPassOnce();
    const [first] = await harness.listForwards();
    const [nonce = 0] = await listNonces();
    await ethereum.rpc('anvil_dropTransaction', [first?.txHash]);
    await setGasMoney(1n);
    await expect(sweeper.runPassOnce()).rejects.toThrow('The nodes refused');
    await setGasMoney(PLENTY);

    await sweeper.runPassOnce();

    expect(await listStatuses()).toEqual(['expired', 'expired', 'broadcast']);
    expect(await listNonces()).toEqual([nonce, nonce + 1, nonce]);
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
