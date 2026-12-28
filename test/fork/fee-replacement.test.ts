import type { OperatorTxEntity } from '@app/db';
import { DailyGasCap, LocalKms, eip155SigningDriver } from '@app/signing';
import type { NetworkSweeper } from '@app/sweeper';
import { numberToHex, parseGwei, parseTransaction, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FORK_TEST_ACCOUNTS, resolveSelectedForkProfiles } from './config.js';
import { useForkHarness, type RegisteredPayment } from './harness.js';

const AMOUNT = 100_000_000n;
const TIP = parseGwei('1');
const PLENTY = 10n ** 20n;

describe.each(resolveSelectedForkProfiles())('a forward that waits to be mined (%s)', (profile) => {
  const harness = useForkHarness(profile);
  const { ethereum } = harness;
  let sweeper: NetworkSweeper;

  beforeEach(async () => {
    await setGasMoney(PLENTY);
    ethereum.proxy.answer('eth_maxPriorityFeePerGas', { result: numberToHex(TIP) });
    sweeper = harness.createSweeper();
  });

  const setGasMoney = (amount: bigint): Promise<unknown> =>
    ethereum.rpc('anvil_setBalance', [FORK_TEST_ACCOUNTS.operatorAddress, numberToHex(amount)]);

  const listOutcomes = async (): Promise<string[][]> =>
    (await harness.listForwards()).map(({ txHash, status }) => [txHash, status]);

  const listStatuses = async (): Promise<string[]> =>
    (await harness.listForwards()).map(({ status }) => status);

  async function receivePayment(): Promise<RegisteredPayment> {
    const payment = await harness.registerPayment({ asset: 'USDC', amount: AMOUNT });
    const { blockNumber } = await ethereum.pay(payment.depositAddress, AMOUNT, ethereum.usdc);
    await harness.recordBlocksFrom(BigInt(blockNumber));
    return payment;
  }

  async function sendForwardThatWaits(): Promise<OperatorTxEntity> {
    await receivePayment();
    await ethereum.rpc('evm_setAutomine', [false]);
    await sweeper.runPassOnce();
    const [forward] = await harness.listForwards();
    if (forward === undefined) throw new Error('No forward was sent');
    return forward;
  }

  async function newestForward(): Promise<OperatorTxEntity> {
    const forward = (await harness.listForwards()).at(-1);
    if (forward === undefined) throw new Error('No forward was sent');
    return forward;
  }

  const setNextTry = ({ digest }: RegisteredPayment, at: string): Promise<unknown> =>
    harness.dataSource.query(
      `UPDATE unswept_balances SET next_attempt_at = ${at} WHERE digest = $1`,
      [digest],
    );

  async function waitAMinute(): Promise<void> {
    await harness.dataSource.query(
      `UPDATE operator_txs SET broadcast_at = broadcast_at - interval '1 minute'`,
    );
  }

  /** Anvil would throw transactions away that offer less than its base fee, so only the answer changes. */
  function setGasPrice(gwei: number): void {
    const result = numberToHex(parseGwei(String(gwei)));
    ethereum.proxy.answer('eth_gasPrice', { result });
  }

  async function raiseFee(gwei = 100): Promise<OperatorTxEntity> {
    setGasPrice(gwei);
    await waitAMinute();
    await sweeper.runPassOnce();
    return newestForward();
  }

  async function mineOnly(forward: OperatorTxEntity, other?: OperatorTxEntity): Promise<void> {
    await ethereum.rpc('anvil_setNextBlockBaseFeePerGas', ['0x1']);
    if (other !== undefined) {
      await ethereum.rpc('anvil_dropTransaction', [other.txHash]);
      await ethereum.rpc('eth_sendRawTransaction', [toHex(forward.rawTx)]);
    }
    await ethereum.mineBlock();
    await ethereum.rpc('evm_setAutomine', [true]);
  }

  it('keeps its fee as long as the market takes it', async () => {
    const forward = await sendForwardThatWaits();
    await waitAMinute();

    await sweeper.runPassOnce();

    expect(await listOutcomes()).toEqual([[forward.txHash, 'broadcast']]);
  });

  it('keeps its fee for a while when the market asks for more', async () => {
    const forward = await sendForwardThatWaits();
    setGasPrice(100);

    await sweeper.runPassOnce();

    expect(await listOutcomes()).toEqual([[forward.txHash, 'broadcast']]);
  });

  it('raises its fee as often as the market does', async () => {
    await sendForwardThatWaits();
    await raiseFee(100);
    await raiseFee(300);

    expect(await harness.listForwards()).toHaveLength(3);
  });

  it('is not signed again once the sweeper is told to stop', async () => {
    const forward = await sendForwardThatWaits();
    setGasPrice(100);
    await waitAMinute();
    ethereum.proxy.beforeAnswering('eth_gasPrice', () => sweeper.stop());

    await sweeper.runPassOnce();

    expect(await listOutcomes()).toEqual([[forward.txHash, 'broadcast']]);
  });

  it('is sent once in a pass, and holds up the next payment', async () => {
    const next = await receivePayment();
    await setNextTry(next, `now() + interval '1 hour'`);
    await sendForwardThatWaits();
    await setNextTry(next, 'now()');
    const send = vi.fn();
    ethereum.proxy.beforeAnswering('eth_sendRawTransaction', send);

    await sweeper.runPassOnce();

    expect(send).toHaveBeenCalledOnce();
    expect(await harness.listForwards()).toHaveLength(1);
  });

  it('counts the original when it is mined instead of the replacement, then forwards the next payment', async () => {
    const original = await sendForwardThatWaits();
    const replacement = await raiseFee();
    await mineOnly(original, replacement);

    await sweeper.runPassOnce();
    expect(await listOutcomes()).toEqual([
      [original.txHash, 'included'],
      [replacement.txHash, 'replaced'],
    ]);

    await receivePayment();
    await sweeper.runPassOnce();
    expect(await harness.listForwards()).toHaveLength(3);
  });

  it('counts the replacement when that one is mined', async () => {
    const original = await sendForwardThatWaits();
    const replacement = await raiseFee();
    expect(replacement.txHash).not.toBe(original.txHash);
    await mineOnly(replacement);

    await sweeper.runPassOnce();

    expect(await listOutcomes()).toEqual([
      [original.txHash, 'replaced'],
      [replacement.txHash, 'included'],
    ]);
  });

  describe('after a reorg dropped the block', () => {
    let first: RegisteredPayment;
    let next: RegisteredPayment;

    beforeEach(async () => {
      first = await receivePayment();
      next = await receivePayment();
      await setNextTry(next, `now() + interval '1 hour'`);
      await sweeper.runPassOnce();
      await sweeper.runPassOnce();
      expect(await listStatuses()).toEqual(['included']);
      await ethereum.rpc('evm_setAutomine', [false]);
    });

    it('that it was in, raises its fee as any other', async () => {
      const original = await newestForward();
      await ethereum.rpc('anvil_rollback', [1]);
      await setNextTry(first, 'now()');
      await sweeper.runPassOnce();
      await sweeper.runPassOnce();

      const replacement = await raiseFee();
      await mineOnly(replacement);
      await sweeper.runPassOnce();

      expect(await listOutcomes()).toEqual([
        [original.txHash, 'replaced'],
        [replacement.txHash, 'included'],
      ]);
    });

    describe('that the one before it was in', () => {
      beforeEach(async () => {
        await setNextTry(next, 'now()');
        await sweeper.runPassOnce();
        expect(await listStatuses()).toEqual(['included', 'broadcast']);

        await ethereum.rpc('anvil_rollback', [1]);
        await sweeper.runPassOnce();
        expect(await listStatuses()).toEqual(['signed', 'broadcast']);
      });

      it('lets that one go first', async () => {
        await sweeper.runPassOnce();

        expect(await listStatuses()).toEqual(['broadcast', 'broadcast']);
      });

      it('lets that one have a higher fee only if the wallet can pay for both', async () => {
        await sweeper.runPassOnce();
        const [earlier, later] = await harness.listForwards();
        const { gas = 0n } = parseTransaction(
          toHex(earlier?.rawTx ?? Buffer.of()) as `0x02${string}`,
        );
        const cost = gas * (2n * parseGwei('100') + TIP) + BigInt(later?.feeCap ?? 0);

        await setGasMoney(cost - 1n);
        await expect(raiseFee()).rejects.toThrow('cannot pay for the next sweep');
        expect(await harness.listForwards()).toHaveLength(2);

        await setGasMoney(cost);
        await raiseFee();
        expect(await harness.listForwards()).toHaveLength(3);
      });

      it('starts over with the nonce of that one when the nodes refuse it', async () => {
        await setGasMoney(1n);
        await expect(sweeper.runPassOnce()).rejects.toThrow('The nodes refused');
        await setGasMoney(PLENTY);

        await sweeper.runPassOnce();

        expect(await listStatuses()).toEqual(['expired', 'expired', 'broadcast']);
        const [refused, , last] = await harness.listForwards();
        expect(last?.nonce).toBe(refused?.nonce);
      });
    });
  });

  describe('is sent again as it is', () => {
    let forward: OperatorTxEntity;
    let next: RegisteredPayment;

    beforeEach(async () => {
      next = await receivePayment();
      await setNextTry(next, `now() + interval '1 hour'`);
      forward = await sendForwardThatWaits();
      await ethereum.rpc('anvil_dropTransaction', [forward.txHash]);
    });

    afterEach(async () => {
      const found = await ethereum.rpc('eth_getTransactionByHash', [forward.txHash]);
      expect(found).toMatchObject({ hash: forward.txHash });
    });

    it('when its wallet cannot pay for a higher fee', async () => {
      await setGasMoney(BigInt(forward.feeCap));

      await expect(raiseFee()).rejects.toThrow('cannot pay for the next sweep');

      expect(await listOutcomes()).toEqual([[forward.txHash, 'broadcast']]);
    });

    it('when the daily cap has no room for a higher fee', async () => {
      const dailyGasCap = new DailyGasCap({
        caps: { [ethereum.network]: BigInt(forward.feeCap) },
        readSpent: () => Promise.resolve(BigInt(forward.feeCap)),
      });
      sweeper = harness.createSweeper({ signing: harness.createSigning({ dailyGasCap }) });

      await expect(raiseFee()).rejects.toThrow('today');

      expect(await listOutcomes()).toEqual([[forward.txHash, 'broadcast']]);
    });

    it('when another key signs by now, which does not wait for it', async () => {
      const key = generatePrivateKey();
      await ethereum.rpc('anvil_setBalance', [privateKeyToAddress(key), numberToHex(10n ** 20n)]);
      const kms = new LocalKms({ secp256k1Keys: { operator: key }, nodeEnv: 'test' });
      sweeper = harness.createSweeper({ signing: harness.createSigning({ kms }) });
      await setNextTry(next, 'now()');

      await raiseFee();

      expect(await harness.listForwards()).toMatchObject([
        { txHash: forward.txHash, status: 'broadcast' },
        { signerAddress: privateKeyToAddress(key), status: 'broadcast' },
      ]);
    });
  });

  it('is sent again when the nodes forgot it', async () => {
    const forward = await sendForwardThatWaits();
    await ethereum.rpc('anvil_dropTransaction', [forward.txHash]);

    await sweeper.runPassOnce();
    await mineOnly(forward);
    await sweeper.runPassOnce();

    expect(await listOutcomes()).toEqual([[forward.txHash, 'included']]);
  });

  it('evacuates operator ETH to the configured rescue address via SigningService.signEvacuate', async () => {
    const rescue = privateKeyToAddress(generatePrivateKey());
    const signing = harness.createSigning({ evacuateTo: rescue });
    const nonce = BigInt(
      await ethereum.rpc<string>('eth_getTransactionCount', [
        FORK_TEST_ACCOUNTS.operatorAddress,
        'latest',
      ]),
    );
    const evacuateValue = 1_000_000_000_000_000n; // 0.001 ETH
    const gas = BigInt(
      await ethereum.rpc<string>('eth_estimateGas', [
        {
          from: FORK_TEST_ACCOUNTS.operatorAddress,
          to: rescue,
          value: numberToHex(evacuateValue),
        },
      ]),
    );

    const signed = await signing.signEvacuate(eip155SigningDriver, {
      network: ethereum.network,
      to: rescue,
      value: evacuateValue,
      nonce,
      gas,
      maxFeePerGas: parseGwei('50'),
      maxPriorityFeePerGas: TIP,
    });
    await ethereum.rpc('eth_sendRawTransaction', [signed.rawTxHex]);
    await ethereum.mineBlock();

    expect(await ethereum.readBalance(rescue)).toBe(evacuateValue);
  });
});
