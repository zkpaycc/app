import { OperatorTxEntity } from '@app/db';
import type { NetworkSweeper } from '@app/sweeper';
import { numberToHex, parseGwei, type Hex } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FORK_TEST_ACCOUNTS, resolveSelectedForkProfiles } from './config.js';
import { EvmForkHarness, rawRpc } from './harness.js';

const AMOUNT = 100_000_000n;

describe.each(resolveSelectedForkProfiles())('a forward that waits to be mined (%s)', (profile) => {
  let harness: EvmForkHarness;
  let sweeper: NetworkSweeper;

  beforeAll(async () => {
    harness = new EvmForkHarness(profile);
    await harness.start();
  });

  afterAll(async () => {
    await harness.stop();
  });

  beforeEach(async () => {
    await harness.resetCaseState();
    sweeper = harness.createEthSweeper();
  });

  const listForwards = (): Promise<OperatorTxEntity[]> =>
    harness.dataSource.getRepository(OperatorTxEntity).find({ order: { createdAt: 'ASC' } });

  const listOutcomes = async (): Promise<string[][]> =>
    (await listForwards()).map(({ txHash, status }) => [txHash, status]);

  async function receivePayment(): Promise<void> {
    const payment = await harness.registerPayment({
      assetContract: harness.fixtures.usdc,
      amount: AMOUNT,
    });
    const monitor = harness.createEthMonitor((await harness.currentBlockNumber(harness.ethUrl)) + 1n);
    await harness.transferErc20(
      harness.ethUrl,
      harness.fixtures.usdc,
      FORK_TEST_ACCOUNTS.payerAddress,
      payment.depositAddress,
      AMOUNT,
    );
    await harness.mineEmptyBlocks(harness.ethUrl, 1);
    await monitor.runOnce();
    await monitor.stop();
  }

  async function sendForwardThatWaits(): Promise<OperatorTxEntity> {
    await receivePayment();
    await rawRpc(harness.ethUrl, 'evm_setAutomine', [false]);
    await sweeper.runPassOnce();
    return newestForward();
  }

  async function newestForward(): Promise<OperatorTxEntity> {
    const forward = (await listForwards()).at(-1);
    if (forward === undefined) throw new Error('No forward was sent');
    return forward;
  }

  const setNextTry = (at: string): Promise<unknown> =>
    harness.dataSource.query(`UPDATE unswept_balances SET next_attempt_at = ${at}`);

  async function waitAMinute(): Promise<void> {
    await harness.dataSource.query(
      `UPDATE operator_txs SET broadcast_at = broadcast_at - interval '1 minute'`,
    );
  }

  /** Anvil would throw transactions away that offer less than its base fee, so only the answer changes. */
  function setGasPrice(gwei: number): void {
    const result = numberToHex(parseGwei(String(gwei)));
    harness.ethProxy.answer('eth_gasPrice', { result });
  }

  async function raiseFee(gwei = 100): Promise<OperatorTxEntity> {
    setGasPrice(gwei);
    await waitAMinute();
    await sweeper.runPassOnce();
    return newestForward();
  }

  async function mineOnly(forward: OperatorTxEntity, other?: OperatorTxEntity): Promise<void> {
    await rawRpc(harness.ethUrl, 'anvil_setNextBlockBaseFeePerGas', ['0x1']);
    if (other !== undefined) {
      await rawRpc(harness.ethUrl, 'anvil_dropTransaction', [other.txHash]);
      const raw: Hex = `0x${forward.rawTx.toString('hex')}`;
      await rawRpc(harness.ethUrl, 'eth_sendRawTransaction', [raw]);
    }
    await harness.mineEmptyBlocks(harness.ethUrl, 1);
    await rawRpc(harness.ethUrl, 'evm_setAutomine', [true]);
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
    const original = await sendForwardThatWaits();
    const second = await raiseFee(100);
    const third = await raiseFee(300);

    expect(new Set([original.txHash, second.txHash, third.txHash]).size).toBe(3);
    expect(await listForwards()).toHaveLength(3);
  });

  it('is not signed again once the sweeper is told to stop', async () => {
    const forward = await sendForwardThatWaits();
    setGasPrice(100);
    await waitAMinute();
    harness.ethProxy.interrupt('eth_gasPrice', () => sweeper.stop());

    await sweeper.runPassOnce();

    expect(await listOutcomes()).toEqual([[forward.txHash, 'broadcast']]);
  });

  it('is sent once in a pass, and holds up the next payment', async () => {
    await receivePayment();
    await setNextTry(`now() + interval '1 hour'`);
    await sendForwardThatWaits();
    await setNextTry('now()');
    const send = vi.fn();
    harness.ethProxy.interrupt('eth_sendRawTransaction', send);

    await sweeper.runPassOnce();

    expect(send).toHaveBeenCalledOnce();
    expect(await listForwards()).toHaveLength(1);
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
    expect(await listForwards()).toHaveLength(3);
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

  it('is sent again when the nodes forgot it', async () => {
    const forward = await sendForwardThatWaits();
    await rawRpc(harness.ethUrl, 'anvil_dropTransaction', [forward.txHash]);

    await sweeper.runPassOnce();
    await mineOnly(forward);
    await sweeper.runPassOnce();

    expect(await listOutcomes()).toEqual([[forward.txHash, 'included']]);
  });
});
