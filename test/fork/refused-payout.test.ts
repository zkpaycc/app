import type { NetworkSweeper } from '@app/sweeper';
import { getAddress, type Address, type Hex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolveSelectedForkProfiles } from './config.js';
import { TEST_CONTRACTS } from './fixtures/bytecodes.js';
import { useForkHarness, type RegisteredPayment } from './harness.js';

const ETH_AMOUNT = 100_000_000_000_000_000n;
const USDC_AMOUNT = 25_000_000n;
const DESTINATION = getAddress('0x00000000000000000000000000000000000f0f0f');
const TAKES_COINS: Hex = '0x00';
/** Reverts when it is sent any coins, as a contract does that has no payable function for them. */
const TAKES_NO_COINS: Hex = '0x34600557005b5f5ffd';

interface PaidPayment {
  readonly payment: RegisteredPayment;
  readonly refusePayout: () => Promise<unknown>;
  readonly acceptPayout: () => Promise<unknown>;
  readonly readPaidOut: () => Promise<bigint>;
}

describe.each(resolveSelectedForkProfiles())('a payout that is refused (%s)', (profile) => {
  const harness = useForkHarness(profile);
  const { ethereum } = harness;
  const { usdc } = ethereum;
  let sweeper: NetworkSweeper;

  beforeEach(() => {
    sweeper = harness.createSweeper();
  });

  async function payContractWallet(): Promise<PaidPayment> {
    const setWallet = (code: Hex): Promise<unknown> =>
      ethereum.rpc('anvil_setCode', [DESTINATION, code]);
    await setWallet(TAKES_COINS);
    await ethereum.rpc('anvil_setBalance', [DESTINATION, '0x0']);
    return {
      payment: await receive('ETH', ETH_AMOUNT),
      refusePayout: () => setWallet(TAKES_NO_COINS),
      acceptPayout: () => setWallet(TAKES_COINS),
      readPaidOut: () => ethereum.readBalance(DESTINATION),
    };
  }

  async function payWithToken(): Promise<PaidPayment> {
    const setToken = (code: Hex): Promise<unknown> => ethereum.rpc('anvil_setCode', [usdc, code]);
    return {
      payment: await receive('USDC', USDC_AMOUNT, usdc),
      refusePayout: () => setToken(TEST_CONTRACTS.RevertingToken.deployedBytecode),
      acceptPayout: () => setToken(TEST_CONTRACTS.TestERC20.deployedBytecode),
      readPaidOut: () => ethereum.readBalance(DESTINATION, usdc),
    };
  }

  async function receive(
    asset: 'ETH' | 'USDC',
    amount: bigint,
    token?: Address,
  ): Promise<RegisteredPayment> {
    const terms = { destination: DESTINATION, asset, amount, attachWebhook: false };
    const payment = await harness.registerPayment(terms);
    const { blockNumber } = await ethereum.pay(payment.depositAddress, amount, token);
    await harness.recordBlocksFrom(BigInt(blockNumber));
    return payment;
  }

  async function runPassWhenDue(): Promise<void> {
    await harness.dataSource.query('UPDATE unswept_balances SET next_attempt_at = now()');
    await sweeper.runPassOnce();
  }

  it.each([
    ['a contract that does not take the coin', payContractWallet, ETH_AMOUNT],
    ['a token that its issuer has frozen', payWithToken, USDC_AMOUNT],
  ])('by %s costs gas once, and is sent as soon as it would work', async (_, pay, amount) => {
    const { payment, refusePayout, acceptPayout, readPaidOut } = await pay();
    await refusePayout();

    await sweeper.runPassOnce();
    await sweeper.runPassOnce();
    await runPassWhenDue();
    await runPassWhenDue();

    expect(await harness.listForwards()).toHaveLength(1);
    expect(await harness.findUnswept(payment)).toMatchObject({
      attempts: 3,
      lastError: expect.stringMatching(/^The payout would be refused: /) as unknown,
    });

    await acceptPayout();
    await runPassWhenDue();

    expect(await harness.listForwards()).toHaveLength(2);
    expect(await readPaidOut()).toBe((amount * 995n) / 1000n);
  });

  it('is only believed when a node says so clearly', async () => {
    const { readPaidOut } = await payContractWallet();
    await harness.dataSource.query(
      `UPDATE unswept_balances SET attempts = 1, last_error = 'frozen'`,
    );
    ethereum.proxy.answer('eth_call', { error: { code: -32_601, message: 'unknown method' } });

    await sweeper.runPassOnce();

    expect(await readPaidOut()).toBe((ETH_AMOUNT * 995n) / 1000n);
  });
});
