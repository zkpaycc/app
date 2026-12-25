import {
  EventEntity,
  OperatorTxEntity,
  PaymentEntity,
  TransferEntity,
} from '@app/db';
import { selectSweepCandidates } from '@app/sweeper';
import { schemeConstants as evmSchemeConstants } from '@zkpay/sdk/evm';
import request from 'supertest';
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  pad,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FORK_CHAIN_PINS,
  FORK_TEST_ACCOUNTS,
  resolveSelectedForkProfiles,
  type ForkProfile,
} from './config.js';
import {
  BATCH_7702_ABI,
  EMIT_THEN_REVERT_ABI,
  ENTRYPOINT_4337_ABI,
  ETH_FORWARDER_ABI,
  EvmForkHarness,
  MINI_SAFE_ABI,
  MULTISEND_ABI,
  UPGRADEABLE_PROXY_ABI,
  encodeMultiSendPacked,
  rawRpc,
  waitForReceipt,
} from './harness.js';

const ERC20_TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

function defineForkSuiteForProfile(profile: ForkProfile): void {
  describe(`TEST-02 EVM fork integration suite [${profile}]`, () => {
    let harness: EvmForkHarness;

    beforeAll(async () => {
      harness = new EvmForkHarness(profile);
      await harness.start();
    });

    afterAll(async () => {
      await harness.stop();
    });

    beforeEach(async () => {
      await harness.resetCaseState();
    });

    it('1. USDC payment, exact amount -> Seen then Paid, verified webhooks, swept with ceil fee', async () => {
      const amount = 100_000_000n;
      const expectedFee = 500_000n; // ceil(100_000_000 * 50 / 10_000)
      const expectedMerchant = amount - expectedFee;
      const scheme = evmSchemeConstants();

      const payment = await harness.registerPayment({
        assetContract: harness.fixtures.usdc,
        amount,
      });

      const merchantBefore = await harness.readErc20Balance(
        harness.ethUrl,
        harness.fixtures.usdc,
        payment.destination,
      );
      const treasuryBefore = await harness.readErc20Balance(
        harness.ethUrl,
        harness.fixtures.usdc,
        scheme.treasury as Address,
      );

      const startBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;
      const monitor = harness.createEthMonitor(startBlock);

      try {
        const payReceipt = await harness.transferErc20(
          harness.ethUrl,
          harness.fixtures.usdc,
          FORK_TEST_ACCOUNTS.payerAddress,
          payment.depositAddress,
          amount,
        );

        // Tip block -> Seen (depth = 1 not yet reached)
        await monitor.runOnce();
        await harness.flushRelay();
        const seenPayment = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payment.digest, 'hex') });
        expect(seenPayment.status).toBe('seen');
        expect(seenPayment.receivedPending).toBe(amount.toString(10));
        expect(seenPayment.receivedConfirmed).toBe('0');
        await harness.webhookReceiver.waitForEvent('payment.seen', payment.id);

        // Advance 1 block -> Confirmed / Paid
        await harness.mineEmptyBlocks(harness.ethUrl, 1);
        await monitor.runOnce();
        await harness.flushRelay();

        const paidPayment = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payment.digest, 'hex') });
        expect(paidPayment.status).toBe('paid');
        expect(paidPayment.receivedConfirmed).toBe(amount.toString(10));
        await harness.webhookReceiver.waitForEvent('payment.confirmed', payment.id);

        const inTransfers = await harness.dataSource.getRepository(TransferEntity).find({
          where: { direction: 'in' },
        });
        expect(inTransfers).toHaveLength(1);
        expect(inTransfers[0]?.txHash).toBe(payReceipt.transactionHash.toLowerCase());
        expect(inTransfers[0]?.source).toBe('log:0');
        expect(inTransfers[0]?.status).toBe('confirmed');
        expect(inTransfers[0]?.match).toBe('expected');

        // Sweeper sweeps exact balance with ceil fee
        const candidates = await selectSweepCandidates(
          harness.dataSource,
          harness.redis,
          harness.registry.client,
          FORK_CHAIN_PINS.ethereum.caip2,
        );
        expect(candidates).toHaveLength(1);
        const sweeper = harness.createEthSweeper();
        const sweepRes = await sweeper.executeCandidates(candidates);
        expect(sweepRes.sweptCount).toBe(1);
        expect(sweepRes.txHash).toMatch(/^0x[0-9a-f]{64}$/);
        expect((await sweeper.trackBroadcastTransactions()).included).toBe(1);

        // Confirm sweep block in monitor -> settlement row + payment.forwarded
        await harness.mineEmptyBlocks(harness.ethUrl, 1);
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.forwarded', payment.id);

        const settlements = await harness.dataSource.getRepository(TransferEntity).find({
          where: { direction: 'sweep', status: 'confirmed' },
        });
        expect(settlements).toHaveLength(1);
        expect(settlements[0]?.match).toBe('swept');
        expect(settlements[0]?.amount).toBe(expectedMerchant.toString(10));
        expect(settlements[0]?.feeAmount).toBe(expectedFee.toString(10));

        const finalPayment = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payment.digest, 'hex') });
        expect(finalPayment.status).toBe('paid');
        expect(finalPayment.settlementStatus).toBe('forwarded');

        const merchantAfter = await harness.readErc20Balance(
          harness.ethUrl,
          harness.fixtures.usdc,
          payment.destination,
        );
        const treasuryAfter = await harness.readErc20Balance(
          harness.ethUrl,
          harness.fixtures.usdc,
          scheme.treasury as Address,
        );
        expect(merchantAfter - merchantBefore).toBe(expectedMerchant);
        expect(treasuryAfter - treasuryBefore).toBe(expectedFee);
        expect(harness.webhookReceiver.rejected).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });

    it('2. Reverted transaction that emitted a token log before reverting -> no transfer row, no event', async () => {
      const amount = 100_000_000n;
      const payment = await harness.registerPayment({
        assetContract: harness.fixtures.usdc,
        amount,
      });

      const startBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;

      // Send a REAL reverting tx on Anvil that executes usdc.transfer(deposit, amount) and then reverts
      const revertData = encodeFunctionData({
        abi: EMIT_THEN_REVERT_ABI,
        functionName: 'transferThenRevert',
        args: [harness.fixtures.usdc, payment.depositAddress, amount],
      });
      const revertHash = await rawRpc<Hex>(harness.ethUrl, 'eth_sendTransaction', [
        {
          from: FORK_TEST_ACCOUNTS.payerAddress,
          to: harness.fixtures.emitThenRevert,
          data: revertData,
          gas: '0x100000',
        },
      ]);
      const revertReceipt = await waitForReceipt(harness.ethUrl, revertHash);
      expect(revertReceipt.status).toBe('0x0');

      // Leak the pre-revert Transfer log onto the real status=0x0 receipt via the HTTP proxy so
      // removing the receipt.status === '0x1' guard is guaranteed to turn this test red.
      harness.ethProxy.injectLeakedLogOnRevertedTx(revertHash, {
        address: harness.fixtures.usdc.toLowerCase(),
        topics: [
          ERC20_TRANSFER_TOPIC,
          pad(harness.fixtures.emitThenRevert, { size: 32 }).toLowerCase(),
          pad(payment.depositAddress, { size: 32 }).toLowerCase(),
        ],
        data: pad(`0x${amount.toString(16)}`, { size: 32 }),
        transactionHash: revertHash.toLowerCase(),
        logIndex: '0x0',
        transactionIndex: '0x0',
        blockNumber: revertReceipt.blockNumber,
        blockHash: revertReceipt.blockHash,
        removed: false,
      });

      // Also send a reverted native ETH tx to verify native receipt status gating
      const ethRevertData = encodeFunctionData({
        abi: EMIT_THEN_REVERT_ABI,
        functionName: 'sendEthThenRevert',
        args: [payment.depositAddress],
      });
      const ethRevertHash = await rawRpc<Hex>(harness.ethUrl, 'eth_sendTransaction', [
        {
          from: FORK_TEST_ACCOUNTS.payerAddress,
          to: harness.fixtures.emitThenRevert,
          value: `0x${(100_000_000_000_000_000n).toString(16)}`,
          data: ethRevertData,
          gas: '0x100000',
        },
      ]);
      const ethRevertReceipt = await waitForReceipt(harness.ethUrl, ethRevertHash);
      expect(ethRevertReceipt.status).toBe('0x0');

      await harness.mineEmptyBlocks(harness.ethUrl, 1);
      const monitor = harness.createEthMonitor(startBlock);
      try {
        await monitor.runOnce();
        await harness.flushRelay();
        await new Promise<void>((r) => {
          setTimeout(r, 150);
        });

        expect(harness.ethProxy.metrics.leakedRevertedLogsInjected).toBeGreaterThanOrEqual(1);

        const transfers = await harness.dataSource.getRepository(TransferEntity).find();
        expect(transfers).toHaveLength(0);

        const events = await harness.dataSource.getRepository(EventEntity).find();
        expect(events).toHaveLength(0);

        const storedPayment = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payment.digest, 'hex') });
        expect(storedPayment.status).toBe('waiting');
        expect(storedPayment.receivedConfirmed).toBe('0');
        expect(storedPayment.receivedPending).toBe('0');
        expect(harness.webhookReceiver.accepted).toHaveLength(0);
      } finally {
        await monitor.stop();
      }
    });

    it('3. The same block read twice -> one row keyed (caip2, tx hash, source)', async () => {
      const amount = 100_000_000n;
      const payment = await harness.registerPayment({
        assetContract: harness.fixtures.usdc,
        amount,
      });

      const startBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;
      const payReceipt = await harness.transferErc20(
        harness.ethUrl,
        harness.fixtures.usdc,
        FORK_TEST_ACCOUNTS.payerAddress,
        payment.depositAddress,
        amount,
      );
      await harness.mineEmptyBlocks(harness.ethUrl, 1);

      for (let reading = 1; reading <= 2; reading += 1) {
        await harness.forgetMonitorCursors();
        const monitor = harness.createEthMonitor(startBlock);
        try {
          await monitor.runOnce();
        } finally {
          await monitor.stop();
        }
      }

      await harness.flushRelay();
      await harness.webhookReceiver.waitForEvent('payment.confirmed', payment.id);

      const transfers = await harness.dataSource.getRepository(TransferEntity).find({
        where: { direction: 'in' },
      });
      expect(transfers).toHaveLength(1);
      expect(transfers[0]?.network).toBe(FORK_CHAIN_PINS.ethereum.caip2);
      expect(transfers[0]?.txHash).toBe(payReceipt.transactionHash.toLowerCase());
      expect(transfers[0]?.source).toBe('log:0');
      expect(transfers[0]?.amount).toBe(amount.toString(10));

      const storedPayment = await harness.dataSource
        .getRepository(PaymentEntity)
        .findOneByOrFail({ digest: Buffer.from(payment.digest, 'hex') });
      expect(storedPayment.status).toBe('paid');
      expect(storedPayment.receivedConfirmed).toBe(amount.toString(10));
      expect(harness.webhookReceiver.rejected).toEqual([]);
    });

    it('4. RPC returns a null block, then the real one -> block is read again, nothing skipped', async () => {
      const amount = 100_000_000n;
      const payment = await harness.registerPayment({
        assetContract: harness.fixtures.usdc,
        amount,
      });

      const startBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;
      const payReceipt = await harness.transferErc20(
        harness.ethUrl,
        harness.fixtures.usdc,
        FORK_TEST_ACCOUNTS.payerAddress,
        payment.depositAddress,
        amount,
      );
      const payBlock = BigInt(payReceipt.blockNumber);
      await harness.mineEmptyBlocks(harness.ethUrl, 1);

      // Inject 2 consecutive null responses for the payment block through the HTTP proxy
      harness.ethProxy.injectNullBlocks([payBlock], 2);

      const monitor = harness.createEthMonitor(startBlock);
      try {
        await monitor.runOnce();
        expect(await harness.dataSource.getRepository(TransferEntity).count()).toBe(0);

        await vi.waitFor(
          async () => {
            await monitor.runOnce();
            expect(await harness.dataSource.getRepository(TransferEntity).count()).toBe(1);
          },
          { timeout: 15_000, interval: 500 },
        );
        expect(harness.ethProxy.metrics.nullBlocksInjected).toBe(2);
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.confirmed', payment.id);

        const transfers = await harness.dataSource.getRepository(TransferEntity).find({
          where: { direction: 'in' },
        });
        expect(transfers).toHaveLength(1);
        expect(transfers[0]?.blockNumber).toBe(payBlock.toString(10));
        expect(transfers[0]?.status).toBe('confirmed');

        const storedPayment = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payment.digest, 'hex') });
        expect(storedPayment.status).toBe('paid');
        expect(harness.webhookReceiver.rejected).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });

    it('5. Reorg at the tip after Seen -> transfer goes dropped, payment returns to Waiting, no payment.confirmed', async () => {
      const amount = 100_000_000n;
      const payment = await harness.registerPayment({
        assetContract: harness.fixtures.usdc,
        amount,
      });

      const anchorBlock = await harness.mineEmptyBlocks(harness.ethUrl, 1);
      const monitor = harness.createEthMonitor(anchorBlock);

      try {
        await monitor.runOnce();

        // Payment lands at the tip (depth = 1 -> detected / Seen, NOT confirmed)
        await harness.transferErc20(
          harness.ethUrl,
          harness.fixtures.usdc,
          FORK_TEST_ACCOUNTS.payerAddress,
          payment.depositAddress,
          amount,
        );
        await monitor.runOnce();
        await harness.flushRelay();

        const seenPayment = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payment.digest, 'hex') });
        expect(seenPayment.status).toBe('seen');
        await harness.webhookReceiver.waitForEvent('payment.seen', payment.id);

        // Reorg tip block with real Anvil `anvil_reorg` (replaces tip with empty canonical block) + mine next block
        await rawRpc(harness.ethUrl, 'anvil_reorg', [1, []]);
        await harness.mineEmptyBlocks(harness.ethUrl, 1);

        await monitor.runOnce();
        await harness.flushRelay();
        await new Promise<void>((r) => {
          setTimeout(r, 200);
        });

        const rows = await harness.dataSource.getRepository(TransferEntity).find({
          where: { direction: 'in' },
        });
        expect(rows).toHaveLength(1);
        expect(rows[0]?.status).toBe('dropped');

        const revertedPayment = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payment.digest, 'hex') });
        expect(revertedPayment.status).toBe('waiting');
        expect(revertedPayment.receivedPending).toBe('0');
        expect(revertedPayment.receivedConfirmed).toBe('0');

        const emittedTypes = harness.webhookReceiver.eventTypesForPayment(payment.id);
        expect(emittedTypes).toContain('payment.seen');
        expect(emittedTypes).not.toContain('payment.confirmed');
        expect(harness.webhookReceiver.rejected).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });

    it(`6. Native ETH sent by a contract (internal call) -> credited via ${profile === 'osaka' ? 'callTracer traces' : 'EIP-7708 system logs'}`, async () => {
      const amount = 100_000_000_000_000_000n; // 0.1 ETH
      const expectedFee = 500_000_000_000_000n;
      const expectedMerchant = amount - expectedFee;
      const scheme = evmSchemeConstants();

      const payment = await harness.registerPayment({ amount });
      const merchantBefore = await harness.readEthBalance(harness.ethUrl, payment.destination);
      const treasuryBefore = await harness.readEthBalance(harness.ethUrl, scheme.treasury as Address);

      const startBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;
      const forwardData = encodeFunctionData({
        abi: ETH_FORWARDER_ABI,
        functionName: 'forward',
        args: [payment.depositAddress],
      });
      const fwdHash = await rawRpc<Hex>(harness.ethUrl, 'eth_sendTransaction', [
        {
          from: FORK_TEST_ACCOUNTS.payerAddress,
          to: harness.fixtures.ethForwarder,
          value: `0x${amount.toString(16)}`,
          data: forwardData,
          gas: '0x100000',
        },
      ]);
      const fwdReceipt = await waitForReceipt(harness.ethUrl, fwdHash);
      expect(fwdReceipt.status).toBe('0x1');
      await harness.mineEmptyBlocks(harness.ethUrl, 1);

      const monitor = harness.createEthMonitor(startBlock);
      try {
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.confirmed', payment.id);

        const inTransfers = await harness.dataSource.getRepository(TransferEntity).find({
          where: { direction: 'in' },
        });
        expect(inTransfers).toHaveLength(1);
        expect(inTransfers[0]?.amount).toBe(amount.toString(10));
        expect(inTransfers[0]?.status).toBe('confirmed');
        if (profile === 'osaka') {
          expect(inTransfers[0]?.method).toBe('trace');
          expect(inTransfers[0]?.source).toBe('trace:0');
        } else {
          expect(inTransfers[0]?.method).toBe('eip7708');
          expect(inTransfers[0]?.source).toMatch(/^log:[0-9]+$/);
        }

        // Sweep & verify settlement
        const candidates = await selectSweepCandidates(
          harness.dataSource,
          harness.redis,
          harness.registry.client,
          FORK_CHAIN_PINS.ethereum.caip2,
        );
        const sweeper = harness.createEthSweeper();
        const sweepRes = await sweeper.executeCandidates(candidates);
        expect(sweepRes.sweptCount).toBe(1);
        expect((await sweeper.trackBroadcastTransactions()).included).toBe(1);

        await harness.mineEmptyBlocks(harness.ethUrl, 1);
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.forwarded', payment.id);

        const merchantAfter = await harness.readEthBalance(harness.ethUrl, payment.destination);
        const treasuryAfter = await harness.readEthBalance(harness.ethUrl, scheme.treasury as Address);
        expect(merchantAfter - merchantBefore).toBe(expectedMerchant);
        expect(treasuryAfter - treasuryBefore).toBe(expectedFee);
        expect(harness.webhookReceiver.rejected).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });

    it('7. ERC-4337 bundle with two user operations, the second failing -> only the successful one is credited', async () => {
      const amount = 50_000_000_000_000_000n; // 0.05 ETH
      const paySuccess = await harness.registerPayment({ amount });
      const payFailed = await harness.registerPayment({ amount });

      const startBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;
      const bundleData = encodeFunctionData({
        abi: ENTRYPOINT_4337_ABI,
        functionName: 'handleOps',
        args: [
          [
            {
              sender: FORK_TEST_ACCOUNTS.payerAddress,
              target: paySuccess.depositAddress,
              value: amount,
              callData: '0x',
              revertAfter: false,
            },
            {
              sender: FORK_TEST_ACCOUNTS.delegatedEoaAddress,
              target: payFailed.depositAddress,
              value: amount,
              callData: '0x',
              revertAfter: true,
            },
          ],
        ],
      });

      const bundleHash = await rawRpc<Hex>(harness.ethUrl, 'eth_sendTransaction', [
        {
          from: FORK_TEST_ACCOUNTS.payerAddress,
          to: harness.fixtures.entryPoint4337,
          value: `0x${(amount * 2n).toString(16)}`,
          data: bundleData,
          gas: '0x200000',
        },
      ]);
      const bundleReceipt = await waitForReceipt(harness.ethUrl, bundleHash);
      expect(bundleReceipt.status).toBe('0x1');
      await harness.mineEmptyBlocks(harness.ethUrl, 1);

      const monitor = harness.createEthMonitor(startBlock);
      try {
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.confirmed', paySuccess.id);

        const inTransfers = await harness.dataSource.getRepository(TransferEntity).find({
          where: { direction: 'in' },
        });
        expect(inTransfers).toHaveLength(1);
        expect(inTransfers[0]?.digest?.toString('hex')).toBe(paySuccess.digest);
        expect(inTransfers[0]?.amount).toBe(amount.toString(10));

        const p1 = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(paySuccess.digest, 'hex') });
        const p2 = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payFailed.digest, 'hex') });
        expect(p1.status).toBe('paid');
        expect(p2.status).toBe('waiting');
        expect(p2.receivedConfirmed).toBe('0');
        expect(harness.webhookReceiver.eventsForPayment(payFailed.id)).toHaveLength(0);
        expect(harness.webhookReceiver.rejected).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });

    it('8. EIP-7702 delegated EOA paying two deposits in one transaction -> two rows, two payments', async () => {
      const amount = 50_000_000_000_000_000n; // 0.05 ETH
      const pay1 = await harness.registerPayment({ amount });
      const pay2 = await harness.registerPayment({ amount });

      const startBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;

      const eoaAccount = privateKeyToAccount(FORK_TEST_ACCOUNTS.delegatedEoaKey);
      const wallet = createWalletClient({
        account: eoaAccount,
        chain: mainnet,
        transport: http(harness.ethUrl),
      });
      const pub = createPublicClient({ chain: mainnet, transport: http(harness.ethUrl) });

      const nonce = await pub.getTransactionCount({ address: eoaAccount.address });
      const authorization = await wallet.signAuthorization({
        contractAddress: harness.fixtures.batch7702Delegate,
        nonce: nonce + 1,
      });

      const batchCalldata = encodeFunctionData({
        abi: BATCH_7702_ABI,
        functionName: 'executeBatch',
        args: [
          [
            { target: pay1.depositAddress, value: amount, data: '0x' },
            { target: pay2.depositAddress, value: amount, data: '0x' },
          ],
        ],
      });

      const txHash = await wallet.sendTransaction({
        authorizationList: [authorization],
        to: eoaAccount.address,
        data: batchCalldata,
        gas: 800_000n,
      });
      const receipt = await pub.waitForTransactionReceipt({ hash: txHash });
      expect(receipt.status).toBe('success');

      const delegatedCode = await pub.getCode({ address: eoaAccount.address });
      expect(delegatedCode?.toLowerCase()).toBe(
        `0xef0100${harness.fixtures.batch7702Delegate.slice(2).toLowerCase()}`,
      );

      await harness.mineEmptyBlocks(harness.ethUrl, 1);

      const monitor = harness.createEthMonitor(startBlock);
      try {
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.confirmed', pay1.id);
        await harness.webhookReceiver.waitForEvent('payment.confirmed', pay2.id);

        const inTransfers = await harness.dataSource.getRepository(TransferEntity).find({
          where: { direction: 'in', txHash: txHash.toLowerCase() },
        });
        expect(inTransfers).toHaveLength(2);
        expect(new Set(inTransfers.map((t) => t.source)).size).toBe(2);

        const p1 = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(pay1.digest, 'hex') });
        const p2 = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(pay2.digest, 'hex') });
        expect(p1.status).toBe('paid');
        expect(p2.status).toBe('paid');

        // Sweep both via sweepMany in a single transaction
        const candidates = await selectSweepCandidates(
          harness.dataSource,
          harness.redis,
          harness.registry.client,
          FORK_CHAIN_PINS.ethereum.caip2,
        );
        expect(candidates).toHaveLength(2);
        const sweeper = harness.createEthSweeper();
        const sweepRes = await sweeper.executeCandidates(candidates);
        expect(sweepRes.sweptCount).toBe(2);
        expect((await sweeper.trackBroadcastTransactions()).included).toBe(1);

        await harness.mineEmptyBlocks(harness.ethUrl, 1);
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.forwarded', pay1.id);
        await harness.webhookReceiver.waitForEvent('payment.forwarded', pay2.id);
        expect(harness.webhookReceiver.rejected).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });

    it('9. Safe MultiSend paying two deposits -> two rows from one transaction', async () => {
      const amount = 50_000_000_000_000_000n; // 0.05 ETH
      const pay1 = await harness.registerPayment({ amount });
      const pay2 = await harness.registerPayment({ amount });

      const startBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;
      const packed = encodeMultiSendPacked([
        { to: pay1.depositAddress, value: amount, data: '0x' },
        { to: pay2.depositAddress, value: amount, data: '0x' },
      ]);
      const multiSendData = encodeFunctionData({
        abi: MULTISEND_ABI,
        functionName: 'multiSend',
        args: [packed],
      });
      const safeExecData = encodeFunctionData({
        abi: MINI_SAFE_ABI,
        functionName: 'execDelegateCall',
        args: [harness.fixtures.multiSend, multiSendData],
      });

      const safeTxHash = await rawRpc<Hex>(harness.ethUrl, 'eth_sendTransaction', [
        {
          from: FORK_TEST_ACCOUNTS.payerAddress,
          to: harness.fixtures.safe,
          value: `0x${(amount * 2n).toString(16)}`,
          data: safeExecData,
          gas: '0x200000',
        },
      ]);
      const safeRec = await waitForReceipt(harness.ethUrl, safeTxHash);
      expect(safeRec.status).toBe('0x1');
      await harness.mineEmptyBlocks(harness.ethUrl, 1);

      const monitor = harness.createEthMonitor(startBlock);
      try {
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.confirmed', pay1.id);
        await harness.webhookReceiver.waitForEvent('payment.confirmed', pay2.id);

        const inTransfers = await harness.dataSource.getRepository(TransferEntity).find({
          where: { direction: 'in', txHash: safeTxHash.toLowerCase() },
        });
        expect(inTransfers).toHaveLength(2);
        expect(new Set(inTransfers.map((t) => t.source)).size).toBe(2);

        const p1 = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(pay1.digest, 'hex') });
        const p2 = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(pay2.digest, 'hex') });
        expect(p1.status).toBe('paid');
        expect(p2.status).toBe('paid');
        expect(harness.webhookReceiver.rejected).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });

    it('10. Partial, then top-up -> Partial, then Paid, then swept in full', async () => {
      const total = 100_000_000n;
      const firstLeg = 40_000_000n;
      const secondLeg = 60_000_000n;
      const payment = await harness.registerPayment({
        assetContract: harness.fixtures.usdc,
        amount: total,
      });

      const startBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;
      const monitor = harness.createEthMonitor(startBlock);

      try {
        // Leg 1: 40 USDC -> Partial
        await harness.transferErc20(
          harness.ethUrl,
          harness.fixtures.usdc,
          FORK_TEST_ACCOUNTS.payerAddress,
          payment.depositAddress,
          firstLeg,
        );
        await harness.mineEmptyBlocks(harness.ethUrl, 1);
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.partial', payment.id);

        const partialPay = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payment.digest, 'hex') });
        expect(partialPay.status).toBe('partial');
        expect(partialPay.amountStatus).toBe('partial');
        expect(partialPay.receivedConfirmed).toBe(firstLeg.toString(10));

        // Leg 2: 60 USDC top-up -> Paid
        await harness.transferErc20(
          harness.ethUrl,
          harness.fixtures.usdc,
          FORK_TEST_ACCOUNTS.payerAddress,
          payment.depositAddress,
          secondLeg,
        );
        await harness.mineEmptyBlocks(harness.ethUrl, 1);
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.confirmed', payment.id);

        const paidPay = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payment.digest, 'hex') });
        expect(paidPay.status).toBe('paid');
        expect(paidPay.receivedConfirmed).toBe(total.toString(10));

        // Sweeper sweeps the combined 100 USDC
        const candidates = await selectSweepCandidates(
          harness.dataSource,
          harness.redis,
          harness.registry.client,
          FORK_CHAIN_PINS.ethereum.caip2,
        );
        expect(candidates).toHaveLength(1);
        const sweeper = harness.createEthSweeper();
        const sweepRes = await sweeper.executeCandidates(candidates);
        expect(sweepRes.sweptCount).toBe(1);
        expect((await sweeper.trackBroadcastTransactions()).included).toBe(1);

        await harness.mineEmptyBlocks(harness.ethUrl, 1);
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.forwarded', payment.id);

        const settlements = await harness.dataSource.getRepository(TransferEntity).find({
          where: { direction: 'sweep', status: 'confirmed' },
        });
        expect(settlements).toHaveLength(1);
        expect(settlements[0]?.amount).toBe('99500000');
        expect(settlements[0]?.feeAmount).toBe('500000');
        expect(harness.webhookReceiver.rejected).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });

    it('11. Wrong network (paid on Base fork for an Ethereum payment) -> wrong_network row, never forwarded by bot (D-126)', async () => {
      const amount = 100_000_000n;
      // Home network is Ethereum (eip155:1)
      const payment = await harness.registerPayment({
        assetContract: harness.fixtures.usdc,
        amount,
        networkRefHex: FORK_CHAIN_PINS.ethereum.networkRefHex,
      });

      const baseStartBlock = (await harness.currentBlockNumber(harness.baseUrl)) + 1n;

      // Payer sends Base USDC on the Base Anvil node to the identical CREATE2 deposit address
      await harness.transferErc20(
        harness.baseUrl,
        FORK_CHAIN_PINS.base.usdcAddress,
        FORK_TEST_ACCOUNTS.payerAddress,
        payment.depositAddress,
        amount,
      );

      const baseMonitor = harness.createBaseMonitor(baseStartBlock);
      try {
        await baseMonitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.wrong_network', payment.id);

        const rows = await harness.dataSource.getRepository(TransferEntity).find({
          where: { direction: 'in' },
        });
        expect(rows).toHaveLength(1);
        expect(rows[0]?.network).toBe(FORK_CHAIN_PINS.base.caip2);
        expect(rows[0]?.match).toBe('wrong_network');
        expect(rows[0]?.status).toBe('confirmed');
        expect(rows[0]?.digest?.toString('hex')).toBe(payment.digest);

        const storedPayment = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payment.digest, 'hex') });
        expect(storedPayment.status).toBe('wrong_network');
        expect(storedPayment.exceptions).toContain('wrong_network');

        // D-126: bot NEVER selects or forwards wrong-network funds on either Base or Ethereum
        const baseCandidates = await selectSweepCandidates(
          harness.dataSource,
          harness.redis,
          harness.registry.client,
          FORK_CHAIN_PINS.base.caip2,
        );
        const ethCandidates = await selectSweepCandidates(
          harness.dataSource,
          harness.redis,
          harness.registry.client,
          FORK_CHAIN_PINS.ethereum.caip2,
        );
        expect(baseCandidates).toHaveLength(0);
        expect(ethCandidates).toHaveLength(0);

        const remainingBaseBal = await harness.readErc20Balance(
          harness.baseUrl,
          FORK_CHAIN_PINS.base.usdcAddress,
          payment.depositAddress,
        );
        expect(remainingBaseBal).toBe(amount);
        expect(harness.webhookReceiver.rejected).toEqual([]);
      } finally {
        await baseMonitor.stop();
      }
    });

    it('12. Registration with a destination that rejects ETH -> refused with destination_rejects_native, nothing stored (D-111)', async () => {
      const { id } = harness.mintPaymentId({
        destination: harness.fixtures.rejectEthDest,
        amount: 100_000_000_000_000_000n,
      });

      const res = await request(harness.apiServer)
        .post('/v2/payments')
        .send({ id, webhook_url: harness.webhookReceiver.url })
        .expect(422);

      const body = res.body as { error: { code: string } };
      expect(body.error.code).toBe('destination_rejects_native');

      const storedCount = await harness.dataSource.getRepository(PaymentEntity).count();
      expect(storedCount).toBe(0);
    });

    it('13. Destination upgraded to reject ETH after registration -> PayoutDeferred, payment Held, payment.deferred, zero fee', async () => {
      const amount = 100_000_000_000_000_000n; // 0.1 ETH
      const scheme = evmSchemeConstants();

      // Deploy proxy initially delegating to AcceptEthImpl -> passes D-111 probe at registration
      const proxyDest = await harness.deployUpgradeableDestinationProxy(
        harness.fixtures.acceptEthImpl,
      );
      const payment = await harness.registerPayment({
        destination: proxyDest,
        amount,
      });

      const startBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;
      const treasuryBefore = await harness.readEthBalance(harness.ethUrl, scheme.treasury as Address);

      // Payer sends 0.1 ETH to the deposit
      const payHash = await rawRpc<Hex>(harness.ethUrl, 'eth_sendTransaction', [
        {
          from: FORK_TEST_ACCOUNTS.payerAddress,
          to: payment.depositAddress,
          value: `0x${amount.toString(16)}`,
        },
      ]);
      expect((await waitForReceipt(harness.ethUrl, payHash)).status).toBe('0x1');
      await harness.mineEmptyBlocks(harness.ethUrl, 1);

      const monitor = harness.createEthMonitor(startBlock);
      try {
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.confirmed', payment.id);

        // Upgrade proxy destination to RejectEthDestination AFTER registration & payment
        const upgradeData = encodeFunctionData({
          abi: UPGRADEABLE_PROXY_ABI,
          functionName: 'upgrade',
          args: [harness.fixtures.rejectEthDest],
        });
        const upgHash = await rawRpc<Hex>(harness.ethUrl, 'eth_sendTransaction', [
          {
            from: FORK_TEST_ACCOUNTS.operatorAddress,
            to: proxyDest,
            data: upgradeData,
            gas: '0x100000',
          },
        ]);
        expect((await waitForReceipt(harness.ethUrl, upgHash)).status).toBe('0x1');

        // Sweeper executes sweep -> contract emits PayoutDeferred(address(0), amount), takes 0 fee
        const candidates = await selectSweepCandidates(
          harness.dataSource,
          harness.redis,
          harness.registry.client,
          FORK_CHAIN_PINS.ethereum.caip2,
        );
        expect(candidates).toHaveLength(1);
        const sweeper = harness.createEthSweeper();
        const sweepRes = await sweeper.executeCandidates(candidates);
        expect(sweepRes.sweptCount).toBe(1);
        expect((await sweeper.trackBroadcastTransactions()).included).toBe(1);

        await harness.mineEmptyBlocks(harness.ethUrl, 1);
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.deferred', payment.id);

        // Zero fee taken, full ETH stays safely inside deposit
        const treasuryAfter = await harness.readEthBalance(harness.ethUrl, scheme.treasury as Address);
        const depositAfter = await harness.readEthBalance(harness.ethUrl, payment.depositAddress);
        expect(treasuryAfter - treasuryBefore).toBe(0n);
        expect(depositAfter).toBe(amount);

        const settlements = await harness.dataSource.getRepository(TransferEntity).find({
          where: { direction: 'sweep', status: 'confirmed' },
        });
        expect(settlements).toHaveLength(1);
        expect(settlements[0]?.match).toBe('deferred');
        expect(settlements[0]?.amount).toBe(amount.toString(10));
        expect(settlements[0]?.feeAmount).toBe('0');

        const heldPayment = await harness.dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payment.digest, 'hex') });
        expect(heldPayment.status).toBe('held');
        expect(heldPayment.settlementStatus).toBe('held');
        expect(heldPayment.exceptions).toContain('held');
        expect(harness.webhookReceiver.rejected).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });

    it('14. Reverting token beside a good token -> good asset swept with fee, bad asset deferred', async () => {
      const goodAmount = 100_000_000n;
      const badAmount = 50_000_000n;
      const expectedFee = 500_000n;
      const expectedMerchant = goodAmount - expectedFee;
      const scheme = evmSchemeConstants();

      const payment = await harness.registerPayment({
        assetContract: harness.fixtures.usdc,
        amount: goodAmount,
      });

      const merchantBefore = await harness.readErc20Balance(
        harness.ethUrl,
        harness.fixtures.usdc,
        payment.destination,
      );
      const treasuryBefore = await harness.readErc20Balance(
        harness.ethUrl,
        harness.fixtures.usdc,
        scheme.treasury as Address,
      );

      const startBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;

      // Fund the SAME deposit with BOTH good USDC AND RevertingToken
      await harness.transferErc20(
        harness.ethUrl,
        harness.fixtures.usdc,
        FORK_TEST_ACCOUNTS.payerAddress,
        payment.depositAddress,
        goodAmount,
      );
      await harness.mintErc20(
        harness.ethUrl,
        harness.fixtures.revertingToken,
        payment.depositAddress,
        badAmount,
      );
      await harness.mineEmptyBlocks(harness.ethUrl, 1);

      const monitor = harness.createEthMonitor(startBlock);
      try {
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.confirmed', payment.id);

        // Sweeper selects BOTH assets for the deposit and sweeps them in one call
        const candidates = await selectSweepCandidates(
          harness.dataSource,
          harness.redis,
          harness.registry.client,
          FORK_CHAIN_PINS.ethereum.caip2,
        );
        expect(candidates).toHaveLength(2);
        const sweeper = harness.createEthSweeper();
        const sweepRes = await sweeper.executeCandidates(candidates);
        expect(sweepRes.sweptCount).toBe(1);
        expect((await sweeper.trackBroadcastTransactions()).included).toBe(1);

        await harness.mineEmptyBlocks(harness.ethUrl, 1);
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.forwarded', payment.id);
        await harness.webhookReceiver.waitForEvent('payment.deferred', payment.id);

        const settlements = await harness.dataSource.getRepository(TransferEntity).find({
          where: { direction: 'sweep', status: 'confirmed' },
        });
        expect(settlements).toHaveLength(2);

        const usdcSettlement = settlements.find(
          (s) => s.asset.toLowerCase() === `eip155:1/erc20:${harness.fixtures.usdc.toLowerCase()}`,
        );
        const rvtSettlement = settlements.find(
          (s) =>
            s.asset.toLowerCase() ===
            `eip155:1/erc20:${harness.fixtures.revertingToken.toLowerCase()}`,
        );

        expect(usdcSettlement?.match).toBe('swept');
        expect(usdcSettlement?.amount).toBe(expectedMerchant.toString(10));
        expect(usdcSettlement?.feeAmount).toBe(expectedFee.toString(10));

        expect(rvtSettlement?.match).toBe('deferred');
        expect(rvtSettlement?.amount).toBe(badAmount.toString(10));
        expect(rvtSettlement?.feeAmount).toBe('0');

        const merchantAfter = await harness.readErc20Balance(
          harness.ethUrl,
          harness.fixtures.usdc,
          payment.destination,
        );
        const treasuryAfter = await harness.readErc20Balance(
          harness.ethUrl,
          harness.fixtures.usdc,
          scheme.treasury as Address,
        );
        const rvtAtDeposit = await harness.readErc20Balance(
          harness.ethUrl,
          harness.fixtures.revertingToken,
          payment.depositAddress,
        );
        expect(merchantAfter - merchantBefore).toBe(expectedMerchant);
        expect(treasuryAfter - treasuryBefore).toBe(expectedFee);
        expect(rvtAtDeposit).toBe(badAmount);
        expect(harness.webhookReceiver.rejected).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });

    it('15. Sweeper killed between broadcast and receipt -> restart finds tx by hash, zero second send', async () => {
      const amount = 100_000_000n;
      const payment = await harness.registerPayment({
        assetContract: harness.fixtures.usdc,
        amount,
      });

      const startBlock = (await harness.currentBlockNumber(harness.ethUrl)) + 1n;
      await harness.transferErc20(
        harness.ethUrl,
        harness.fixtures.usdc,
        FORK_TEST_ACCOUNTS.payerAddress,
        payment.depositAddress,
        amount,
      );
      await harness.mineEmptyBlocks(harness.ethUrl, 1);

      const monitor = harness.createEthMonitor(startBlock);
      try {
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.confirmed', payment.id);

        const nonceBefore = BigInt(
          await rawRpc<Hex>(harness.ethUrl, 'eth_getTransactionCount', [
            FORK_TEST_ACCOUNTS.operatorAddress,
            'latest',
          ]),
        );

        // Pause automining so the broadcast sweep sits pending in the mempool (no receipt yet)
        await rawRpc(harness.ethUrl, 'evm_setAutomine', [false]);

        const candidates1 = await selectSweepCandidates(
          harness.dataSource,
          harness.redis,
          harness.registry.client,
          FORK_CHAIN_PINS.ethereum.caip2,
        );
        expect(candidates1).toHaveLength(1);

        // Sweeper #1 signs, persists operator_txs, broadcasts -> then simulate kill BEFORE receipt
        const sweeper1 = harness.createEthSweeper();
        const res1 = await sweeper1.executeCandidates(candidates1);
        expect(res1.sweptCount).toBe(1);
        expect(res1.txHash).toMatch(/^0x[0-9a-f]{64}$/);

        // Simulate even harsher crash window: killed after broadcast before DB status updated to 'broadcast'
        await harness.dataSource.query(
          `UPDATE operator_txs SET status = 'signed', broadcast_at = NULL WHERE tx_hash = $1`,
          [res1.txHash],
        );

        // Sweeper #2 restarts while tx is STILL pending in mempool -> finds tx by hash via eth_getTransactionByHash
        const sweeper2 = harness.createEthSweeper();
        const midTrack = await sweeper2.trackBroadcastTransactions();
        expect(midTrack.included).toBe(0);
        const candidatesWhilePending = await selectSweepCandidates(
          harness.dataSource,
          harness.redis,
          harness.registry.client,
          FORK_CHAIN_PINS.ethereum.caip2,
        );
        expect(candidatesWhilePending).toHaveLength(0);
        const secondAttemptWhilePending = await sweeper2.executeCandidates(candidates1);
        expect(secondAttemptWhilePending.sweptCount).toBe(0);
        expect(secondAttemptWhilePending.txHash).toBeNull();

        // Now mine the pending block and re-enable automining; restart Sweeper #3 to resolve receipt by hash
        await harness.mineEmptyBlocks(harness.ethUrl, 1);
        await rawRpc(harness.ethUrl, 'evm_setAutomine', [true]);

        const sweeper3 = harness.createEthSweeper();
        const finalTrack = await sweeper3.trackBroadcastTransactions();
        expect(finalTrack.included).toBe(1);

        const opTxs = await harness.dataSource.getRepository(OperatorTxEntity).find();
        expect(opTxs).toHaveLength(1);
        expect(opTxs[0]?.txHash).toBe(res1.txHash);
        expect(opTxs[0]?.status).toBe('included');

        const nonceAfter = BigInt(
          await rawRpc<Hex>(harness.ethUrl, 'eth_getTransactionCount', [
            FORK_TEST_ACCOUNTS.operatorAddress,
            'latest',
          ]),
        );
        expect(nonceAfter - nonceBefore).toBe(1n);

        // Confirm sweep block in monitor -> settlement recorded, payment.forwarded verified
        await harness.mineEmptyBlocks(harness.ethUrl, 1);
        await monitor.runOnce();
        await harness.flushRelay();
        await harness.webhookReceiver.waitForEvent('payment.forwarded', payment.id);

        const settlements = await harness.dataSource.getRepository(TransferEntity).find({
          where: { direction: 'sweep', status: 'confirmed' },
        });
        expect(settlements).toHaveLength(1);
        expect(settlements[0]?.txHash).toBe(res1.txHash?.toLowerCase());
        expect(harness.webhookReceiver.rejected).toEqual([]);
      } finally {
        await rawRpc(harness.ethUrl, 'evm_setAutomine', [true]).catch(() => {});
        await monitor.stop();
      }
    });

    it('16. ETH payment with no amount, paid again after the first forward -> both arrivals reported and forwarded', async () => {
      const amounts = [100_000_000_000_000_000n, 200_000_000_000_000_000n];
      const payment = await harness.registerPayment({});
      const merchantBefore = await harness.readEthBalance(harness.ethUrl, payment.destination);
      const depositCode = (): Promise<Hex> =>
        rawRpc<Hex>(harness.ethUrl, 'eth_getCode', [payment.depositAddress, 'latest']);
      const monitor = harness.createEthMonitor(
        (await harness.currentBlockNumber(harness.ethUrl)) + 1n,
      );
      const sweeper = harness.createEthSweeper();

      const payAndForward = async (amount: bigint): Promise<void> => {
        const hash = await rawRpc<Hex>(harness.ethUrl, 'eth_sendTransaction', [
          {
            from: FORK_TEST_ACCOUNTS.payerAddress,
            to: payment.depositAddress,
            value: `0x${amount.toString(16)}`,
          },
        ]);
        expect((await waitForReceipt(harness.ethUrl, hash)).status).toBe('0x1');
        await harness.mineEmptyBlocks(harness.ethUrl, 1);
        await monitor.runOnce();
        await harness.flushRelay();

        const candidates = await selectSweepCandidates(
          harness.dataSource,
          harness.redis,
          harness.registry.client,
          FORK_CHAIN_PINS.ethereum.caip2,
        );
        expect((await sweeper.executeCandidates(candidates)).sweptCount).toBe(1);
        expect((await sweeper.trackBroadcastTransactions()).included).toBe(1);
        await harness.mineEmptyBlocks(harness.ethUrl, 1);
        await monitor.runOnce();
        await harness.flushRelay();
      };

      try {
        expect(await depositCode()).toBe('0x');
        await payAndForward(amounts[0] ?? 0n);
        expect(await depositCode()).not.toBe('0x');
        await payAndForward(amounts[1] ?? 0n);

        await vi.waitFor(() => {
          const events = harness.webhookReceiver.eventsForPayment(payment.id);
          const confirmed = events.filter(({ event }) => event.type === 'payment.confirmed');
          expect(confirmed.map(({ event }) => event.data['transfer'])).toEqual(
            amounts.map((amount) => expect.objectContaining({ amount: String(amount) }) as unknown),
          );
          expect(events.filter(({ event }) => event.type === 'payment.forwarded')).toHaveLength(2);
        });
        const received = (await harness.readEthBalance(harness.ethUrl, payment.destination)) - merchantBefore;
        const total = 300_000_000_000_000_000n;
        expect(received).toBe(total - (total * 50n) / 10_000n);
        expect(harness.webhookReceiver.rejected).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });
  });
}

for (const profile of resolveSelectedForkProfiles()) {
  defineForkSuiteForProfile(profile);
}
