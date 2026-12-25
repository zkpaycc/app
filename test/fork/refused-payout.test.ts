import { OperatorTxEntity, UnsweptBalanceEntity } from '@app/db';
import type { NetworkSweeper } from '@app/sweeper';
import { getAddress, numberToHex, type Hex } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FORK_TEST_ACCOUNTS, resolveSelectedForkProfiles } from './config.js';
import { TEST_CONTRACTS } from './fixtures/bytecodes.js';
import { EvmForkHarness, rawRpc, waitForReceipt, type RegisteredPaymentInfo } from './harness.js';

const { payerAddress } = FORK_TEST_ACCOUNTS;
const ETH_AMOUNT = 100_000_000_000_000_000n;
const USDC_AMOUNT = 25_000_000n;
const DESTINATION = getAddress('0x00000000000000000000000000000000000f0f0f');
const TAKES_COINS: Hex = '0x00';
/** Reverts when it is sent any coins, as a contract does that has no payable function for them. */
const TAKES_NO_COINS: Hex = '0x34600557005b5f5ffd';

interface PaidPayment {
  readonly payment: RegisteredPaymentInfo;
  readonly refusePayout: () => Promise<unknown>;
  readonly acceptPayout: () => Promise<unknown>;
  readonly readPaidOut: () => Promise<bigint>;
}

describe.each(resolveSelectedForkProfiles())('a payout that is refused (%s)', (profile) => {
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

  const rpc = <T>(method: string, params: readonly unknown[]): Promise<T> =>
    rawRpc<T>(harness.ethUrl, method, params);

  async function payContractWallet(): Promise<PaidPayment> {
    const setWallet = (code: Hex): Promise<unknown> => rpc('anvil_setCode', [DESTINATION, code]);
    const readPaidOut = async (): Promise<bigint> =>
      BigInt(await rpc<Hex>('eth_getBalance', [DESTINATION, 'latest']));
    await setWallet(TAKES_COINS);
    await rpc('anvil_setBalance', [DESTINATION, '0x0']);
    const payment = await harness.registerPayment({
      destination: DESTINATION,
      amount: ETH_AMOUNT,
      attachWebhook: false,
    });
    const transfer = { from: payerAddress, to: payment.depositAddress, gas: '0x40000' };
    const hash = await rpc<Hex>('eth_sendTransaction', [
      { ...transfer, value: numberToHex(ETH_AMOUNT) },
    ]);
    await waitForReceipt(harness.ethUrl, hash);
    return {
      payment,
      refusePayout: () => setWallet(TAKES_NO_COINS),
      acceptPayout: () => setWallet(TAKES_COINS),
      readPaidOut,
    };
  }

  async function payWithToken(): Promise<PaidPayment> {
    const { usdc } = harness.fixtures;
    const setToken = (code: Hex): Promise<unknown> => rpc('anvil_setCode', [usdc, code]);
    const payment = await harness.registerPayment({
      destination: DESTINATION,
      assetContract: usdc,
      amount: USDC_AMOUNT,
      attachWebhook: false,
    });
    const { depositAddress } = payment;
    await harness.transferErc20(harness.ethUrl, usdc, payerAddress, depositAddress, USDC_AMOUNT);
    return {
      payment,
      refusePayout: () => setToken(TEST_CONTRACTS.RevertingToken.deployedBytecode),
      acceptPayout: () => setToken(TEST_CONTRACTS.TestERC20.deployedBytecode),
      readPaidOut: () => harness.readErc20Balance(harness.ethUrl, usdc, DESTINATION),
    };
  }

  async function recordFrom(block: bigint): Promise<void> {
    await harness.mineEmptyBlocks(harness.ethUrl, 1);
    const monitor = harness.createEthMonitor(block);
    await monitor.runOnce();
    await monitor.stop();
  }

  const countForwards = (): Promise<number> =>
    harness.dataSource.getRepository(OperatorTxEntity).count();

  const readBalance = ({ digest }: RegisteredPaymentInfo): Promise<UnsweptBalanceEntity> =>
    harness.dataSource
      .getRepository(UnsweptBalanceEntity)
      .findOneByOrFail({ digest: Buffer.from(digest, 'hex') });

  async function runPassWhenDue(): Promise<void> {
    await harness.dataSource.query('UPDATE unswept_balances SET next_attempt_at = now()');
    await sweeper.runPassOnce();
  }

  it.each([
    ['a contract that does not take the coin', payContractWallet, ETH_AMOUNT],
    ['a token that its issuer has frozen', payWithToken, USDC_AMOUNT],
  ])('by %s costs gas once, and is sent as soon as it would work', async (_, pay, amount) => {
    const firstBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;
    const { payment, refusePayout, acceptPayout, readPaidOut } = await pay();
    await recordFrom(firstBlock);
    await refusePayout();

    await sweeper.runPassOnce();
    await sweeper.runPassOnce();
    await runPassWhenDue();
    await runPassWhenDue();

    expect(await countForwards()).toBe(1);
    const { attempts, lastError } = await readBalance(payment);
    expect(attempts).toBe(3);
    expect(lastError).toMatch(/^The payout would be refused: /);

    await acceptPayout();
    await runPassWhenDue();

    expect(await countForwards()).toBe(2);
    expect(await readPaidOut()).toBe((amount * 995n) / 1000n);
  });

  it('is only believed when a node says so clearly', async () => {
    const firstBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;
    const { readPaidOut } = await payContractWallet();
    await recordFrom(firstBlock);
    await harness.dataSource.query(`UPDATE unswept_balances SET attempts = 1, last_error = 'frozen'`);
    harness.ethProxy.answer('eth_call', { error: { code: -32_601, message: 'unknown method' } });

    await sweeper.runPassOnce();

    expect(await readPaidOut()).toBe((ETH_AMOUNT * 995n) / 1000n);
  });
});
