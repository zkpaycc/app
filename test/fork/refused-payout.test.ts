import type { NetworkSweeper } from '@app/sweeper';
import { concat, encodeErrorResult, getAddress, size, toHex, type Address, type Hex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolveSelectedForkProfiles } from './config.js';
import { TEST_CONTRACTS } from './fixtures/bytecodes.js';
import { useForkHarness, type RegisteredPayment } from './harness.js';

const ETH_AMOUNT = 100_000_000_000_000_000n;
const USDC_AMOUNT = 25_000_000n;
const DESTINATION = getAddress('0x00000000000000000000000000000000000f0f0f');
const OTHER_DESTINATION = getAddress('0x00000000000000000000000000000000000f0f0e');
const TAKES_COINS: Hex = '0x00';
/** Reverts when it is sent any coins, as a contract does that has no payable function for them. */
const TAKES_NO_COINS: Hex = '0x34600557005b5f5ffd';

/** The code that reverts with a message, whatever it is called with. */
function revertsWith(message: string): Hex {
  const data = encodeErrorResult({
    abi: [{ type: 'error', name: 'Error', inputs: [{ name: 'message', type: 'string' }] }],
    args: [message],
  });
  const length = toHex(size(data), { size: 3 });
  const copyData = concat(['0x62', length, '0x600e5f39']);
  return concat([copyData, '0x62', length, '0x5ffd', data]);
}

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

  beforeEach(async () => {
    sweeper = harness.createSweeper();
    await ethereum.rpc('anvil_setBalance', [DESTINATION, '0x0']);
    await ethereum.rpc('anvil_setBalance', [OTHER_DESTINATION, '0x0']);
  });

  async function payContractWallet(): Promise<PaidPayment> {
    const setWallet = (code: Hex): Promise<unknown> =>
      ethereum.rpc('anvil_setCode', [DESTINATION, code]);
    await setWallet(TAKES_COINS);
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
    destination = DESTINATION,
  ): Promise<RegisteredPayment> {
    const terms = { destination, asset, amount, attachWebhook: false };
    const payment = await harness.registerPayment(terms);
    const { blockNumber } = await ethereum.pay(payment.depositAddress, amount, token);
    await harness.recordBlocksFrom(BigInt(blockNumber));
    return payment;
  }

  const isPayoutOf = ({ depositAddress }: RegisteredPayment, transaction: unknown): boolean =>
    (transaction as { readonly from: string }).from === depositAddress;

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

  it.each([
    ['holds characters that no line of text has', 'come\0back\nlater', 'come back later'],
    ['is long', 'x'.repeat(100_000), 'x'.repeat(480)],
  ])('holds up no other payment when its text %s', async (_, message, told) => {
    const { payment } = await payContractWallet();
    await ethereum.rpc('anvil_setCode', [DESTINATION, revertsWith(message)]);
    await sweeper.runPassOnce();
    await sweeper.runPassOnce();
    await receive('ETH', ETH_AMOUNT, undefined, OTHER_DESTINATION);

    await runPassWhenDue();

    expect(await ethereum.readBalance(OTHER_DESTINATION)).toBe((ETH_AMOUNT * 995n) / 1000n);
    expect(await harness.findUnswept(payment)).toMatchObject({
      lastError: `The payout would be refused: execution reverted: ${told}`,
    });
  });

  it('is only believed when a node says so clearly', async () => {
    const { payment } = await payContractWallet();
    await harness.dataSource.query(
      `UPDATE unswept_balances SET attempts = 1, last_error = 'frozen'`,
    );
    ethereum.proxy.answer('eth_estimateGas', ([transaction], ask) =>
      isPayoutOf(payment, transaction)
        ? { error: { code: -32_601, message: 'unknown method' } }
        : ask(),
    );

    await sweeper.runPassOnce();

    expect(await harness.findUnswept(payment)).toMatchObject({ attempts: 1, lastError: 'frozen' });
    expect(await harness.listForwards()).toEqual([]);
  });
});
