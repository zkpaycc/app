import { EventEntity, PaymentEntity, type OperatorTxEntity } from '@app/db';
import type { ChainMonitor } from '@app/monitor';
import { schemeConstants } from '@zkpay/sdk/evm';
import {
  concatHex,
  createWalletClient,
  encodeEventTopics,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  http,
  numberToHex,
  pad,
  publicActions,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../eventually.js';
import { runSweepPass } from '../sweep-pass.js';
import type { Receipt } from './anvil-chain.js';
import {
  FORK_TEST_ACCOUNTS,
  resolveSelectedForkProfiles,
  type ForkProfile,
} from './config.js';
import { TEST_CONTRACTS } from './fixtures/bytecodes.js';
import { useForkHarness, type RegisteredPayment } from './harness.js';
import type { Answer } from './rpc-fault-proxy.js';
import { TEST_CONTRACTS_ABI } from './test-contracts.js';

const USDC_AMOUNT = 100_000_000n;
const ETH_AMOUNT = 100_000_000_000_000_000n;
const { delegatedEoaAddress, delegatedEoaKey, operatorAddress, payerAddress } = FORK_TEST_ACCOUNTS;
const treasury = schemeConstants().treasury as Address;

describe.each(resolveSelectedForkProfiles())('EVM fork lifecycle on %s', (profile: ForkProfile) => {
  const harness = useForkHarness(profile, { withBase: profile === 'osaka', withRelay: true });
  const { ethereum, webhookReceiver } = harness;
  const { usdc } = ethereum;
  let monitor: ChainMonitor;

  async function confirmNewBlocks(): Promise<void> {
    await ethereum.mineBlock();
    await monitor.runOnce();
  }

  async function forwardDue(): Promise<OperatorTxEntity[]> {
    const engine = harness.createSweepEngine();
    await runSweepPass(engine);
    await runSweepPass(engine);
    await confirmNewBlocks();
    return harness.listForwards();
  }

  async function watchPayouts({ destination }: RegisteredPayment, token?: Address) {
    const read = async () => ({
      merchant: await ethereum.readBalance(destination, token),
      treasury: await ethereum.readBalance(treasury, token),
    });
    const before = await read();
    return async () => {
      const now = await read();
      return {
        merchant: now.merchant - before.merchant,
        treasury: now.treasury - before.treasury,
      };
    };
  }

  beforeEach(async () => {
    monitor = harness.createMonitor(await ethereum.nextBlockNumber());
  });

  afterEach(async () => {
    await monitor.stop();
    expect(webhookReceiver.rejected).toEqual([]);
  });

  it('stores nothing for a transaction that reverts after its token transfer', async () => {
    const { emitThenRevert } = harness.contracts;
    const payment = await harness.registerPayment({ asset: 'USDC', amount: USDC_AMOUNT });
    const { depositAddress } = payment;
    await ethereum.mint(usdc, emitThenRevert, USDC_AMOUNT);
    const sendToken = encodeFunctionData({
      abi: TEST_CONTRACTS_ABI,
      functionName: 'transferThenRevert',
      args: [usdc, depositAddress, USDC_AMOUNT],
    });
    const sendCoin = encodeFunctionData({
      abi: TEST_CONTRACTS_ABI,
      functionName: 'sendEthThenRevert',
      args: [depositAddress],
    });
    const reverted = await ethereum.send({ to: emitThenRevert, data: sendToken }, 'revert');
    await ethereum.send({ to: emitThenRevert, data: sendCoin, value: ETH_AMOUNT }, 'revert');

    // Nodes leave the log out, so without this the test would pass even if nobody read the status.
    const log = {
      address: usdc,
      topics: encodeEventTopics({
        abi: erc20Abi,
        eventName: 'Transfer',
        args: { from: emitThenRevert, to: depositAddress },
      }),
      data: numberToHex(USDC_AMOUNT, { size: 32 }),
    };
    const leakLog = vi.fn<Answer>(async (_, ask) => {
      const { result } = (await ask()) as { result: readonly Receipt[] };
      const isReverted = ({ transactionHash }: Receipt): boolean =>
        transactionHash === reverted.transactionHash;
      return {
        result: result.map((one) => (isReverted(one) ? { ...one, logs: [log] } : one)),
      };
    });
    ethereum.proxy.answer('eth_getBlockReceipts', leakLog);

    await confirmNewBlocks();

    expect(leakLog).toHaveBeenCalled();
    expect(await harness.listTransfers('in')).toEqual([]);
    expect(await harness.dataSource.getRepository(EventEntity).find()).toEqual([]);
    expect(await harness.readPayment(payment)).toMatchObject({
      status: 'waiting',
      receivedPending: '0',
      receivedConfirmed: '0',
    });
  });

  describe.skipIf(profile !== 'amsterdam')('internal native ETH via EIP-7708 logs', () => {
    it('credits ETH that a contract sends, found in the EIP-7708 logs', async () => {
      const payment = await harness.registerPayment({ amount: ETH_AMOUNT });
      const readPayouts = await watchPayouts(payment);
      const forward = encodeFunctionData({
        abi: TEST_CONTRACTS_ABI,
        functionName: 'forward',
        args: [payment.depositAddress],
      });
      await ethereum.send({ to: harness.contracts.ethForwarder, data: forward, value: ETH_AMOUNT });

      await confirmNewBlocks();
      await webhookReceiver.waitForEvent('payment.confirmed', payment.id);
      expect(await harness.listTransfers('in')).toMatchObject([
        {
          amount: '100000000000000000',
          status: 'confirmed',
          source: expect.stringMatching(/^log:\d+$/) as unknown,
        },
      ]);

      expect(await forwardDue()).toMatchObject([{ status: 'included' }]);
      await webhookReceiver.waitForEvent('payment.forwarded', payment.id);
      expect(await readPayouts()).toEqual({
        merchant: 99_500_000_000_000_000n,
        treasury: 500_000_000_000_000n,
      });
    });

    it('credits only the user operation of an ERC-4337 bundle that did not fail', async () => {
      const paid = await harness.registerPayment({ amount: ETH_AMOUNT });
      const unpaid = await harness.registerPayment({ amount: ETH_AMOUNT });
      const operation = { value: ETH_AMOUNT, callData: '0x' } as const;
      const bundle = encodeFunctionData({
        abi: TEST_CONTRACTS_ABI,
        functionName: 'handleOps',
        args: [
          [
            { ...operation, sender: payerAddress, target: paid.depositAddress, revertAfter: false },
            {
              ...operation,
              sender: delegatedEoaAddress,
              target: unpaid.depositAddress,
              revertAfter: true,
            },
          ],
        ],
      });
      const { entryPoint4337 } = harness.contracts;
      await ethereum.send({ to: entryPoint4337, data: bundle, value: 2n * ETH_AMOUNT });

      await confirmNewBlocks();
      await webhookReceiver.waitForEvent('payment.confirmed', paid.id);

      expect(await harness.listTransfers('in')).toMatchObject([
        { digest: paid.digest, amount: '100000000000000000' },
      ]);
      expect(await harness.readPayment(paid)).toMatchObject({ status: 'paid' });
      expect(await harness.readPayment(unpaid)).toMatchObject({
        status: 'waiting',
        receivedConfirmed: '0',
      });
      expect(webhookReceiver.eventsOf(unpaid.id)).toEqual([]);
    });

    describe('a transaction that pays two deposits', () => {
      let payments: readonly [RegisteredPayment, RegisteredPayment];

      beforeEach(async () => {
        payments = [
          await harness.registerPayment({ amount: ETH_AMOUNT }),
          await harness.registerPayment({ amount: ETH_AMOUNT }),
        ];
      });

      async function expectBothPaidBy(txHash: Hex): Promise<void> {
        await confirmNewBlocks();
        for (const payment of payments) {
          await webhookReceiver.waitForEvent('payment.confirmed', payment.id);
          expect(await harness.readPayment(payment)).toMatchObject({ status: 'paid' });
        }
        expect(await harness.listTransfers('in')).toMatchObject([{ txHash }, { txHash }]);
      }

      it('credits both when an EIP-7702 wallet sends it', async () => {
        const { batch7702Delegate } = harness.contracts;
        const wallet = createWalletClient({
          account: privateKeyToAccount(delegatedEoaKey),
          chain: mainnet,
          transport: http(ethereum.proxy.url),
          pollingInterval: 50,
        }).extend(publicActions);
        const authorization = await wallet.signAuthorization({
          contractAddress: batch7702Delegate,
          executor: 'self',
        });
        const calls = payments.map(
          ({ depositAddress: target }) => ({ target, value: ETH_AMOUNT, data: '0x' }) as const,
        );
        const hash = await wallet.sendTransaction({
          to: delegatedEoaAddress,
          data: encodeFunctionData({
            abi: TEST_CONTRACTS_ABI,
            functionName: 'executeBatch',
            args: [calls],
          }),
          authorizationList: [authorization],
          gas: 800_000n,
        });
        expect(await wallet.waitForTransactionReceipt({ hash })).toMatchObject({ status: 'success' });
        expect(await wallet.getCode({ address: delegatedEoaAddress })).toBe(
          `0xef0100${batch7702Delegate.slice(2).toLowerCase()}`,
        );

        await expectBothPaidBy(hash);

        expect(await forwardDue()).toMatchObject([{ status: 'included' }]);
        for (const { id } of payments) await webhookReceiver.waitForEvent('payment.forwarded', id);
      });

      it('credits both when a Safe sends it with MultiSend', async () => {
        const { multiSend, safe } = harness.contracts;
        const transfers = payments.map(({ depositAddress }) =>
          encodePacked(
            ['uint8', 'address', 'uint256', 'uint256'],
            [0, depositAddress, ETH_AMOUNT, 0n],
          ),
        );
        const sendAll = encodeFunctionData({
          abi: TEST_CONTRACTS_ABI,
          functionName: 'multiSend',
          args: [concatHex(transfers)],
        });
        const execute = encodeFunctionData({
          abi: TEST_CONTRACTS_ABI,
          functionName: 'execDelegateCall',
          args: [multiSend, sendAll],
        });
        const { transactionHash } = await ethereum.send({
          to: safe,
          data: execute,
          value: 2n * ETH_AMOUNT,
        });

        await expectBothPaidBy(transactionHash);
      });
    });
  });

  describe.skipIf(profile !== 'osaka')('native ETH before EIP-7708', () => {
    it('credits and forwards direct EOA ETH transfers, and ignores internal contract ETH sends without error', async () => {
      const direct = await harness.registerPayment({ amount: ETH_AMOUNT });
      const internal = await harness.registerPayment({ amount: ETH_AMOUNT });
      const readPayouts = await watchPayouts(direct);

      await ethereum.pay(direct.depositAddress, ETH_AMOUNT);
      const forward = encodeFunctionData({
        abi: TEST_CONTRACTS_ABI,
        functionName: 'forward',
        args: [internal.depositAddress],
      });
      await ethereum.send({ to: harness.contracts.ethForwarder, data: forward, value: ETH_AMOUNT });

      await confirmNewBlocks();
      await webhookReceiver.waitForEvent('payment.confirmed', direct.id);
      expect(await harness.listTransfers('in')).toMatchObject([
        { digest: direct.digest, amount: '100000000000000000', status: 'confirmed', source: 'tx' },
      ]);
      expect(await harness.readPayment(internal)).toMatchObject({
        status: 'waiting',
        receivedConfirmed: '0',
      });
      expect(webhookReceiver.eventsOf(internal.id)).toEqual([]);

      expect(await forwardDue()).toMatchObject([{ status: 'included' }]);
      await webhookReceiver.waitForEvent('payment.forwarded', direct.id);
      expect(await readPayouts()).toEqual({
        merchant: 99_500_000_000_000_000n,
        treasury: 500_000_000_000_000n,
      });
    });
  });

  it('reports and forwards ETH that arrives again at a payment without an amount', async () => {
    const payment = await harness.registerPayment();
    const readPayouts = await watchPayouts(payment);
    const readCode = (): Promise<Hex> =>
      ethereum.rpc('eth_getCode', [payment.depositAddress, 'latest']);

    expect(await readCode()).toBe('0x');
    for (const amount of [ETH_AMOUNT, 2n * ETH_AMOUNT]) {
      await ethereum.pay(payment.depositAddress, amount);
      await confirmNewBlocks();
      expect((await forwardDue()).at(-1)).toMatchObject({ status: 'included' });
      expect(await readCode()).not.toBe('0x');
    }

    await eventually(() => {
      const events = webhookReceiver.eventsOf(payment.id);
      const confirmed = events.filter(({ type }) => type === 'payment.confirmed');
      expect(confirmed.map(({ data }) => data['transfer'])).toMatchObject([
        { amount: '100000000000000000' },
        { amount: '200000000000000000' },
      ]);
      expect(events.filter(({ type }) => type === 'payment.forwarded')).toHaveLength(2);
    });
    expect(await readPayouts()).toEqual({
      merchant: 298_500_000_000_000_000n,
      treasury: 1_500_000_000_000_000n,
    });
  });

  describe.skipIf(profile !== 'osaka')('hardfork-independent flows', () => {
    it('takes an exact USDC payment from seen to paid, forwards it and rounds the fee up', async () => {
      const payment = await harness.registerPayment({ asset: 'USDC', amount: USDC_AMOUNT });
      const readPayouts = await watchPayouts(payment, usdc);
      const { transactionHash } = await ethereum.pay(payment.depositAddress, USDC_AMOUNT, usdc);

      await monitor.runOnce();
      await webhookReceiver.waitForEvent('payment.seen', payment.id);
      expect(await harness.readPayment(payment)).toMatchObject({
        status: 'seen',
        receivedPending: '100000000',
        receivedConfirmed: '0',
      });

      await confirmNewBlocks();
      await webhookReceiver.waitForEvent('payment.confirmed', payment.id);
      expect(await harness.readPayment(payment)).toMatchObject({
        status: 'paid',
        receivedConfirmed: '100000000',
      });
      expect(await harness.listTransfers('in')).toMatchObject([
        { txHash: transactionHash, source: 'log:0', status: 'confirmed', match: 'expected' },
      ]);

      expect(await forwardDue()).toMatchObject([{ status: 'included' }]);
      await webhookReceiver.waitForEvent('payment.forwarded', payment.id);
      expect(await harness.readPayment(payment)).toMatchObject({
        status: 'paid',
        settlementStatus: 'forwarded',
      });
      expect(await harness.listTransfers('sweep')).toMatchObject([
        { status: 'confirmed', match: 'swept', amount: '99500000', feeAmount: '500000' },
      ]);
      expect(await readPayouts()).toEqual({ merchant: 99_500_000n, treasury: 500_000n });
    });

    it('stores a transfer once when its block is read twice', async () => {
      const payment = await harness.registerPayment({ asset: 'USDC', amount: USDC_AMOUNT });
      const { blockNumber, transactionHash } = await ethereum.pay(
        payment.depositAddress,
        USDC_AMOUNT,
        usdc,
      );

      await harness.recordBlocksFrom(BigInt(blockNumber));
      await harness.recordBlocksFrom(BigInt(blockNumber));

      await webhookReceiver.waitForEvent('payment.confirmed', payment.id);
      expect(await harness.listTransfers('in')).toMatchObject([
        {
          network: ethereum.network,
          txHash: transactionHash,
          source: 'log:0',
          amount: '100000000',
        },
      ]);
      expect(await harness.readPayment(payment)).toMatchObject({
        status: 'paid',
        receivedConfirmed: '100000000',
      });
    });

    it('reads a block again that the node did not have yet', async () => {
      const payment = await harness.registerPayment({ asset: 'USDC', amount: USDC_AMOUNT });
      const { blockNumber } = await ethereum.pay(payment.depositAddress, USDC_AMOUNT, usdc);
      let missing = 2;
      const hideTheBlock: Answer = async (_, ask) => {
        const reply = (await ask()) as { readonly result: { readonly number: Hex } | null };
        if (reply.result?.number !== blockNumber || missing === 0) return reply;
        missing -= 1;
        return { result: null };
      };
      ethereum.proxy.answer('eth_getBlockByNumber', hideTheBlock);
      ethereum.proxy.answer('eth_getBlockByHash', hideTheBlock);

      await confirmNewBlocks();
      expect(await harness.listTransfers('in')).toEqual([]);

      await eventually(
        async () => {
          await monitor.runOnce();
          expect(await harness.listTransfers('in')).toMatchObject([
            { blockNumber: BigInt(blockNumber).toString(10), status: 'confirmed' },
          ]);
        },
        { timeout: 15_000, interval: 500 },
      );
      expect(missing).toBe(0);
      await webhookReceiver.waitForEvent('payment.confirmed', payment.id);
      expect(await harness.readPayment(payment)).toMatchObject({ status: 'paid' });
    });

    it('drops a seen transfer when its block is replaced, and the payment waits again', async () => {
      const payment = await harness.registerPayment({ asset: 'USDC', amount: USDC_AMOUNT });
      await confirmNewBlocks();
      await ethereum.pay(payment.depositAddress, USDC_AMOUNT, usdc);
      await monitor.runOnce();
      await webhookReceiver.waitForEvent('payment.seen', payment.id);
      expect(await harness.readPayment(payment)).toMatchObject({ status: 'seen' });

      await ethereum.rpc('anvil_reorg', [1, []]);
      await confirmNewBlocks();

      expect(await harness.listTransfers('in')).toMatchObject([{ status: 'dropped' }]);
      expect(await harness.readPayment(payment)).toMatchObject({
        status: 'waiting',
        receivedPending: '0',
        receivedConfirmed: '0',
      });
      const events = harness.dataSource.getRepository(EventEntity);
      expect(await events.countBy({ type: 'payment.confirmed' })).toBe(0);
    });

    it('waits for the rest of a partial payment, then forwards all of it', async () => {
      const payment = await harness.registerPayment({ asset: 'USDC', amount: USDC_AMOUNT });
      await ethereum.pay(payment.depositAddress, 40_000_000n, usdc);
      await confirmNewBlocks();
      await webhookReceiver.waitForEvent('payment.partial', payment.id);
      expect(await harness.readPayment(payment)).toMatchObject({
        status: 'partial',
        amountStatus: 'partial',
        receivedConfirmed: '40000000',
      });

      await ethereum.pay(payment.depositAddress, 60_000_000n, usdc);
      await confirmNewBlocks();
      await webhookReceiver.waitForEvent('payment.confirmed', payment.id);
      expect(await harness.readPayment(payment)).toMatchObject({
        status: 'paid',
        receivedConfirmed: '100000000',
      });

      expect(await forwardDue()).toMatchObject([{ status: 'included' }]);
      await webhookReceiver.waitForEvent('payment.forwarded', payment.id);
      expect(await harness.listTransfers('sweep')).toMatchObject([
        { status: 'confirmed', amount: '99500000', feeAmount: '500000' },
      ]);
    });

    it('reports a payment that arrives on Base instead of Ethereum, and leaves it where it is', async () => {
      const { base } = harness;
      const payment = await harness.registerPayment({ asset: 'USDC', amount: USDC_AMOUNT });
      const { blockNumber } = await base.pay(payment.depositAddress, USDC_AMOUNT, base.usdc);

      await harness.recordBlocksFrom(BigInt(blockNumber), base);
      await webhookReceiver.waitForEvent('payment.wrong_network', payment.id);
      expect(await harness.listTransfers('in')).toMatchObject([
        {
          network: base.network,
          digest: payment.digest,
          match: 'wrong_network',
          status: 'confirmed',
        },
      ]);
      expect(await harness.readPayment(payment)).toMatchObject({
        status: 'wrong_network',
        exceptions: expect.arrayContaining(['wrong_network']) as unknown,
      });

      await runSweepPass(harness.createSweepEngine({ chain: base }));
      await runSweepPass(harness.createSweepEngine());
      expect(await harness.listForwards()).toEqual([]);
      expect(await base.readBalance(payment.depositAddress, base.usdc)).toBe(USDC_AMOUNT);
    });

    it.each<[string, () => Address, string]>([
      [
        'a wallet that cannot take ETH',
        () => harness.contracts.rejectEthDest,
        'destination_rejects_native',
      ],
      ['a token contract', () => usdc, 'destination_is_token'],
    ])('refuses a payment to %s, and stores nothing', async (_name, destinationOf, code) => {
      const id = await harness.mintPaymentId({ destination: destinationOf(), amount: ETH_AMOUNT });

      const response = await harness.postPayment(id, webhookReceiver.url).expect(422);

      expect(response.body).toMatchObject({ error: { code } });
      expect(await harness.dataSource.getRepository(PaymentEntity).count()).toBe(0);
    });

    it('holds a payment without a fee when the wallet stops taking ETH after it was created', async () => {
      const { acceptEthImpl, rejectEthDest } = harness.contracts;
      const { creationCode } = TEST_CONTRACTS.UpgradeableDestinationProxy;
      const destination = await ethereum.deploy(concatHex([creationCode, pad(acceptEthImpl)]));
      const payment = await harness.registerPayment({ destination, amount: ETH_AMOUNT });
      const readPayouts = await watchPayouts(payment);
      await ethereum.pay(payment.depositAddress, ETH_AMOUNT);
      await confirmNewBlocks();
      await webhookReceiver.waitForEvent('payment.confirmed', payment.id);

      const upgrade = encodeFunctionData({
        abi: TEST_CONTRACTS_ABI,
        functionName: 'upgrade',
        args: [rejectEthDest],
      });
      await ethereum.send({ to: destination, data: upgrade });
      expect(await forwardDue()).toMatchObject([{ status: 'included' }]);

      await webhookReceiver.waitForEvent('payment.deferred', payment.id);
      expect(await readPayouts()).toEqual({ merchant: 0n, treasury: 0n });
      expect(await ethereum.readBalance(payment.depositAddress)).toBe(ETH_AMOUNT);
      expect(await harness.listTransfers('sweep')).toMatchObject([
        { status: 'confirmed', match: 'deferred', amount: '100000000000000000', feeAmount: '0' },
      ]);
      expect(await harness.readPayment(payment)).toMatchObject({
        status: 'held',
        settlementStatus: 'held',
        exceptions: expect.arrayContaining(['held']) as unknown,
      });
    });

    it('forwards the good token of a deposit and leaves the one that reverts', async () => {
      const { revertingToken } = harness.contracts;
      const payment = await harness.registerPayment({ asset: 'USDC', amount: USDC_AMOUNT });
      const readPayouts = await watchPayouts(payment, usdc);
      await ethereum.pay(payment.depositAddress, USDC_AMOUNT, usdc);
      await ethereum.mint(revertingToken, payment.depositAddress, 50_000_000n);
      await confirmNewBlocks();
      await webhookReceiver.waitForEvent('payment.confirmed', payment.id);

      expect(await forwardDue()).toMatchObject([{ status: 'included' }]);

      await webhookReceiver.waitForEvent('payment.forwarded', payment.id);
      await webhookReceiver.waitForEvent('payment.deferred', payment.id);
      const settlements = await harness.listTransfers('sweep');
      expect(settlements.toSorted((a, b) => a.match.localeCompare(b.match))).toMatchObject([
        {
          asset: `eip155:1/erc20:${revertingToken.toLowerCase()}`,
          match: 'deferred',
          amount: '50000000',
          feeAmount: '0',
        },
        {
          asset: `eip155:1/erc20:${usdc.toLowerCase()}`,
          match: 'swept',
          amount: '99500000',
          feeAmount: '500000',
        },
      ]);
      expect(await readPayouts()).toEqual({ merchant: 99_500_000n, treasury: 500_000n });
      expect(await ethereum.readBalance(payment.depositAddress, revertingToken)).toBe(50_000_000n);
    });

    it('finds its transaction again after a kill between sending and the receipt, and sends no second', async () => {
      const payment = await harness.registerPayment({ asset: 'USDC', amount: USDC_AMOUNT });
      await ethereum.pay(payment.depositAddress, USDC_AMOUNT, usdc);
      await confirmNewBlocks();
      await webhookReceiver.waitForEvent('payment.confirmed', payment.id);
      const countSent = async (): Promise<number> =>
        Number(await ethereum.rpc<Hex>('eth_getTransactionCount', [operatorAddress, 'latest']));
      const sentBefore = await countSent();

      await ethereum.rpc('evm_setAutomine', [false]);
      await runSweepPass(harness.createSweepEngine());
      const [sent] = await harness.listForwards();
      expect(sent).toMatchObject({ status: 'broadcast' });

      await harness.dataSource.query(
        `UPDATE operator_txs SET status = 'signed', broadcast_at = NULL`,
      );
      await runSweepPass(harness.createSweepEngine());
      await ethereum.mineBlock();
      await runSweepPass(harness.createSweepEngine());
      const txHash = sent?.txHash;
      expect(await harness.listForwards()).toMatchObject([{ txHash, status: 'included' }]);
      expect(await countSent()).toBe(sentBefore + 1);

      await confirmNewBlocks();
      await webhookReceiver.waitForEvent('payment.forwarded', payment.id);
      expect(await harness.listTransfers('sweep')).toMatchObject([{ txHash, status: 'confirmed' }]);
    });

    it('sends no payment.seen for a block that a reorg removed', async () => {
      const payment = await harness.registerPayment({ asset: 'USDC', amount: USDC_AMOUNT });
      await confirmNewBlocks();
      await harness.stopRelay();

      await ethereum.pay(payment.depositAddress, USDC_AMOUNT, usdc);
      await monitor.runOnce();
      const seenEvent = await harness.dataSource
        .getRepository(EventEntity)
        .findOneByOrFail({ type: 'payment.seen' });

      await ethereum.rpc('anvil_reorg', [1, []]);
      await ethereum.mineBlock();
      await harness.startRelay();

      await eventually(async () => {
        const deliveries = await harness.dataSource.query<{ status: string; attempt_log: { error: string }[] }[]>(
          `SELECT status, attempt_log FROM webhook_deliveries WHERE event_seq = $1`,
          [seenEvent.seq],
        );
        expect(deliveries).toMatchObject([
          {
            status: 'failed',
            attempt_log: [expect.objectContaining({ error: 'onchain_invalid:tx_not_found' })],
          },
        ]);
      });
      expect(webhookReceiver.eventsOf(payment.id)).toEqual([]);
    });

    it('blocks a webhook whose stored transfer amount disagrees with the real on-chain receipt', async () => {
      const payment = await harness.registerPayment({ asset: 'USDC', amount: USDC_AMOUNT });
      await harness.stopRelay();
      await ethereum.pay(payment.depositAddress, USDC_AMOUNT, usdc);
      await confirmNewBlocks();

      const confirmed = await harness.dataSource
        .getRepository(EventEntity)
        .findOneByOrFail({ type: 'payment.confirmed' });
      await harness.dataSource.query(
        `UPDATE events SET data = jsonb_set(data, '{transfer,amount}', '"1000000000"') WHERE seq = $1`,
        [confirmed.seq],
      );
      await harness.startRelay();

      await eventually(async () => {
        const deliveries = await harness.dataSource.query<{ status: string; attempt_log: { error: string }[] }[]>(
          `SELECT status, attempt_log FROM webhook_deliveries WHERE event_seq = $1`,
          [confirmed.seq],
        );
        expect(deliveries).toMatchObject([
          {
            status: 'failed',
            attempt_log: [expect.objectContaining({ error: 'onchain_invalid:transfer_mismatch' })],
          },
        ]);
      });
      expect(webhookReceiver.eventsOf(payment.id).filter(({ type }) => type === 'payment.confirmed')).toEqual([]);
    });

    it('waits for registry depth finality before confirming a payment', async () => {
      await monitor.stop();
      const firstBlock = await ethereum.nextBlockNumber();
      monitor = harness.createMonitor(firstBlock, ethereum, 2);

      const payment = await harness.registerPayment({ asset: 'USDC', amount: USDC_AMOUNT });
      await ethereum.pay(payment.depositAddress, USDC_AMOUNT, usdc);

      await monitor.runOnce();
      expect(await harness.readPayment(payment)).toMatchObject({
        status: 'seen',
        receivedPending: '100000000',
        receivedConfirmed: '0',
      });

      await ethereum.mineBlock();
      await monitor.runOnce();
      expect(await harness.readPayment(payment)).toMatchObject({
        status: 'seen',
        receivedConfirmed: '0',
      });

      await ethereum.mineBlock();
      await monitor.runOnce();
      expect(await harness.readPayment(payment)).toMatchObject({
        status: 'paid',
        receivedConfirmed: '100000000',
      });
    });
  });
});
