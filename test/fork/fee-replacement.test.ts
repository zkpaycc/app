import type { OperatorTxEntity } from '@app/db';
import type { NetworkSweeper } from '@app/sweeper';
import { numberToHex, parseGwei, toHex } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveSelectedForkProfiles } from './config.js';
import { useForkHarness } from './harness.js';

const AMOUNT = 100_000_000n;

describe.each(resolveSelectedForkProfiles())('a forward that waits to be mined (%s)', (profile) => {
  const harness = useForkHarness(profile);
  const { ethereum } = harness;
  let sweeper: NetworkSweeper;

  beforeEach(() => {
    sweeper = harness.createSweeper();
  });

  const listOutcomes = async (): Promise<string[][]> =>
    (await harness.listForwards()).map(({ txHash, status }) => [txHash, status]);

  async function receivePayment(): Promise<void> {
    const { depositAddress } = await harness.registerPayment({ asset: 'USDC', amount: AMOUNT });
    const { blockNumber } = await ethereum.pay(depositAddress, AMOUNT, ethereum.usdc);
    await harness.recordBlocksFrom(BigInt(blockNumber));
  }

  async function sendForwardThatWaits(): Promise<OperatorTxEntity> {
    await receivePayment();
    await ethereum.rpc('evm_setAutomine', [false]);
    await sweeper.runPassOnce();
    return newestForward();
  }

  async function newestForward(): Promise<OperatorTxEntity> {
    const forward = (await harness.listForwards()).at(-1);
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
    await receivePayment();
    await setNextTry(`now() + interval '1 hour'`);
    await sendForwardThatWaits();
    await setNextTry('now()');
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

  it('is sent again when the nodes forgot it', async () => {
    const forward = await sendForwardThatWaits();
    await ethereum.rpc('anvil_dropTransaction', [forward.txHash]);

    await sweeper.runPassOnce();
    await mineOnly(forward);
    await sweeper.runPassOnce();

    expect(await listOutcomes()).toEqual([[forward.txHash, 'included']]);
  });
});
