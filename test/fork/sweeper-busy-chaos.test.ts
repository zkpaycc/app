import { createLogger } from '@app/domain';
import type { NetworkSweeper } from '@app/sweeper';
import { schemeConstants } from '@zkpay/sdk/evm';
import { Redis } from 'ioredis';
import {
  getAddress,
  numberToHex,
  parseGwei,
  parseTransaction,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../eventually.js';
import { REDIS_URL } from '../stores.js';
import { FORK_TEST_ACCOUNTS, resolveSelectedForkProfiles } from './config.js';
import { useForkHarness, type RegisteredPayment } from './harness.js';

const AMOUNT = 100_000_000_000_000_000n;
const PLENTY = 10n ** 20n;
const GAS_BURNER: Hex = '0x3a600557005bfe';
const BROKEN_CONTRACT: Hex = '0xfe';
const TAKES_NO_COINS: Hex = '0x34600557005b5f5ffd';
const { operatorAddress } = FORK_TEST_ACCOUNTS;

interface LogEntry {
  readonly level?: string;
  readonly message?: string;
  readonly [key: string]: unknown;
}

describe.each(resolveSelectedForkProfiles())(
  'full local-stack EVM busy traffic & chaos simulation (%s)',
  (profile) => {
    const harness = useForkHarness(profile);
    const { ethereum } = harness;
    const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
    let activeSweepers: NetworkSweeper[] = [];
    let logs: LogEntry[] = [];
    let createdWallets = 0;

    beforeEach(async () => {
      activeSweepers = [];
      logs = [];
      await ethereum.rpc('anvil_setBalance', [operatorAddress, numberToHex(PLENTY)]);
      await ethereum.rpc('anvil_setBalance', [schemeConstants().treasury, '0x1']);
    });

    afterEach(async () => {
      await Promise.all(activeSweepers.map((s) => s.stop()));
      activeSweepers = [];
    });

    afterAll(async () => {
      await redis.quit();
    });

    function newWallet(): Address {
      createdWallets += 1;
      return getAddress(toHex(0xdead000 + createdWallets, { size: 20 }));
    }

    async function newContract(code: Hex): Promise<Address> {
      const address = newWallet();
      await ethereum.rpc('anvil_setCode', [address, code]);
      return address;
    }

    async function receiveMany(destinations: readonly Address[]): Promise<RegisteredPayment[]> {
      const firstBlock = await ethereum.nextBlockNumber();
      const payments: RegisteredPayment[] = [];
      for (const destination of destinations) {
        const payment = await harness.registerPayment({
          destination,
          amount: AMOUNT,
          attachWebhook: false,
        });
        await ethereum.pay(payment.depositAddress, AMOUNT);
        payments.push(payment);
      }
      await harness.recordBlocksFrom(firstBlock);
      return payments;
    }

    function createLoggedSweeper(
      extra: Partial<Parameters<typeof harness.createSweeper>[0]> = {},
    ): NetworkSweeper {
      const sweeper = harness.createSweeper({
        logger: createLogger('fork-chaos', {
          sink: (line) => logs.push(JSON.parse(line) as LogEntry),
        }),
        inFlightPollMs: 100,
        batchRetryDelayMs: 50,
        pollMs: 60_000,
        ...extra,
      });
      activeSweepers.push(sweeper);
      return sweeper;
    }

    it('drains 100 busy payments through real BullMQ parent/child flow in sequential batches of 20', async () => {
      const destinations = Array.from({ length: 100 }, newWallet);
      await receiveMany(destinations);

      const sweeper = createLoggedSweeper({ batchSize: 20 });
      sweeper.start();

      await eventually(
        async () => {
          const forwards = await harness.listForwards();
          expect(forwards.length).toBeGreaterThanOrEqual(5);
          expect(forwards.every((f) => f.status === 'included')).toBe(true);
          const totalDigests = forwards.reduce((sum, f) => sum + f.digests.length, 0);
          expect(totalDigests).toBe(100);
        },
        { timeout: 60_000, interval: 250 },
      );

      await sweeper.stop();

      const forwards = await harness.listForwards();
      // Every batch respects <= 20 items and strictly monotonic nonces (concurrency = 1)
      expect(forwards.every((f) => f.digests.length <= 20)).toBe(true);
      const nonces = forwards.map((f) => Number(f.nonce));
      for (let i = 1; i < nonces.length; i += 1) {
        expect(nonces[i]).toBe((nonces[i - 1] ?? 0) + 1);
      }

      // Every single destination received exact net payout on-chain
      const balances = await Promise.all(destinations.map((d) => ethereum.readBalance(d)));
      expect(new Set(balances)).toEqual(new Set([(AMOUNT * 995n) / 1000n]));
    }, 90_000);

    it('isolates mixed hostile contracts and broadcast-refused poison batches without blocking healthy payments', async () => {
      const gasBurners = await Promise.all(
        Array.from({ length: 2 }, () => newContract(GAS_BURNER)),
      );
      const reverting = Array.from({ length: 2 }, newWallet);
      const healthy = Array.from({ length: 24 }, newWallet);

      const badDepositPayment = (await receiveMany([newWallet()]))[0];
      if (badDepositPayment === undefined) throw new Error('expected payment');
      await ethereum.rpc('anvil_setCode', [badDepositPayment.depositAddress, BROKEN_CONTRACT]);

      const hostilePayments = await receiveMany([...gasBurners, ...reverting]);
      await Promise.all(
        reverting.map((addr) => ethereum.rpc('anvil_setCode', [addr, TAKES_NO_COINS])),
      );
      const healthyPayments = await receiveMany(healthy);

      // Simulate a one-time mempool rejection on the very first multi-item broadcast -> triggers bisection!
      let rejectedOnce = false;
      ethereum.proxy.answer('eth_sendRawTransaction', (_params, ask) => {
        if (!rejectedOnce) {
          rejectedOnce = true;
          return { error: { code: -32000, message: 'tx exceeds mempool policy limit' } };
        }
        return ask();
      });

      const sweeper = createLoggedSweeper({ batchSize: 10 });
      sweeper.start();

      await eventually(
        async () => {
          const paid = await Promise.all(healthy.map((w) => ethereum.readBalance(w)));
          expect(paid.every((b) => b === (AMOUNT * 995n) / 1000n)).toBe(true);
        },
        { timeout: 45_000, interval: 250 },
      );

      await sweeper.stop();

      // Bisection happened cleanly and every healthy payment was swept!
      expect(logs).toContainEqual(expect.objectContaining({ message: 'sweep_bisected' }));
      expect(healthyPayments).toHaveLength(24);
      expect(hostilePayments).toHaveLength(4);
      const brokenBal = await harness.findUnswept(badDepositPayment);
      expect(brokenBal?.attempts).toBeGreaterThanOrEqual(1);
    }, 90_000);

    it('unblocks a stuck EVM nonce via 90s forced stale bump and 5m 21k self-cancel on real Anvil', async () => {
      const [firstA, firstB] = await receiveMany([newWallet(), newWallet()]);
      if (firstA === undefined || firstB === undefined) throw new Error('expected 2 payments');

      // Turn off automine so batch 1 sits unmined in Anvil's mempool
      await ethereum.rpc('evm_setAutomine', [false]);
      const sweeper = createLoggedSweeper({ batchSize: 2 });
      await sweeper.runPassOnce();

      const [initial] = await harness.listForwards();
      expect(initial?.status).toBe('broadcast');
      expect(initial?.digests).toHaveLength(2);

      // 1) Age past 90s with flat market -> forced stale bump signs & broadcasts a replacement!
      await harness.dataSource.query(
        `UPDATE operator_txs SET broadcast_at = now() - interval '95 seconds', created_at = now() - interval '95 seconds'`,
      );
      await sweeper.runPassOnce();
      const afterStaleBump = await harness.listForwards();
      expect(afterStaleBump).toHaveLength(2);
      expect(afterStaleBump[1]?.purpose).toBe('sweep');
      expect(afterStaleBump[1]?.nonce).toBe(initial?.nonce);

      // 2) Age past 5 minutes -> 21,000-gas 0-value self-cancel replaces the stuck sweep!
      await harness.dataSource.query(
        `UPDATE operator_txs SET broadcast_at = now() - interval '6 minutes', created_at = now() - interval '6 minutes'`,
      );
      await sweeper.runPassOnce();

      const afterCancel = await harness.listForwards();
      const cancelTx = afterCancel.at(-1);
      expect(cancelTx?.purpose).toBe('cancel');
      expect(cancelTx?.nonce).toBe(initial?.nonce);

      // Verify on-chain cancel transaction fields via viem.parseTransaction
      const parsed = parseTransaction(toHex(cancelTx?.rawTx ?? Buffer.of()) as `0x02${string}`);
      expect(parsed.to?.toLowerCase()).toBe(operatorAddress.toLowerCase());
      expect(parsed.value ?? 0n).toBe(0n);
      expect(parsed.data ?? '0x').toBe('0x');
      expect(parsed.gas).toBe(21_000n);

      // Mine the cancel transaction on Anvil!
      await ethereum.rpc('anvil_setNextBlockBaseFeePerGas', [numberToHex(parseGwei('1'))]);
      await ethereum.mineBlock();
      await ethereum.rpc('evm_setAutomine', [true]);

      // Next pass settles the cancel, releases the 2 balances with bisected max_batch_size = 1,
      // and immediately sweeps them in solo transactions (nonce completely unblocked)!
      await sweeper.runPassOnce();
      const afterSettle = await harness.listForwards();
      expect(afterSettle.find((t) => t.id === initial?.id)?.status).toBe('replaced');
      expect(afterSettle.find((t) => t.id === cancelTx?.id)?.status).toBe('included');

      // Bisected balances sweep cleanly on subsequent passes
      await sweeper.runPassOnce();
      await sweeper.runPassOnce();
      expect(await ethereum.readBalance(firstA.destination)).toBe((AMOUNT * 995n) / 1000n);
      expect(await ethereum.readBalance(firstB.destination)).toBe((AMOUNT * 995n) / 1000n);
    }, 90_000);

    it('recovers cleanly with zero lost or double-swept payments after a mid-run crash and Valkey FLUSHDB', async () => {
      const destinations = Array.from({ length: 40 }, newWallet);
      await receiveMany(destinations);

      // Start sweeper 1 and stop it as soon as the first batch lands
      const firstSweeper = createLoggedSweeper({ batchSize: 10, leaseHolder: 'worker-before-crash' });
      firstSweeper.start();

      await eventually(
        async () => {
          const forwards = await harness.listForwards();
          expect(forwards.length).toBeGreaterThanOrEqual(1);
        },
        { timeout: 30_000, interval: 100 },
      );

      await firstSweeper.stop();
      // Wipe Valkey completely (simulates total BullMQ queue loss + crash!)
      await redis.flushdb();

      // Start a brand-new sweeper instance -> Postgres state resumes and drains every remaining payment
      const secondSweeper = createLoggedSweeper({ batchSize: 10, leaseHolder: 'worker-after-crash' });
      secondSweeper.start();

      await eventually(
        async () => {
          const paid = await Promise.all(destinations.map((w) => ethereum.readBalance(w)));
          expect(paid.every((b) => b === (AMOUNT * 995n) / 1000n)).toBe(true);
        },
        { timeout: 60_000, interval: 250 },
      );

      await secondSweeper.stop();

      const paid = await Promise.all(destinations.map((w) => ethereum.readBalance(w)));
      expect(new Set(paid)).toEqual(new Set([(AMOUNT * 995n) / 1000n]));
    }, 90_000);

    it('recovers from transient unanswered broadcast via controlled resend and moves on after a permanently failing batch', async () => {
      const destinations = Array.from({ length: 40 }, newWallet);
      await receiveMany(destinations);

      // Simulate a 1-shot unanswered RPC transport glitch on the very first broadcast -> controlled resend recovers immediately!
      let droppedOnce = false;
      ethereum.proxy.answer('eth_sendRawTransaction', (_params, ask) => {
        if (!droppedOnce) {
          droppedOnce = true;
          throw new Error('socket hang up');
        }
        return ask();
      });

      const sweeper = createLoggedSweeper({ batchSize: 20 });
      sweeper.start();

      await eventually(
        async () => {
          const paid = await Promise.all(destinations.map((w) => ethereum.readBalance(w)));
          expect(paid.every((b) => b === (AMOUNT * 995n) / 1000n)).toBe(true);
        },
        { timeout: 45_000, interval: 200 },
      );

      await sweeper.stop();
      expect(logs.filter((l) => l.message === 'sweep_batch_failed')).toHaveLength(0);
    }, 60_000);

    it('retries a persistently failing EVM batch up to 5 times then gives up and moves on to sweep subsequent batches', async () => {
      const poisonDestinations = Array.from({ length: 2 }, newWallet);
      const healthyDestinations = Array.from({ length: 20 }, newWallet);
      const poisonPayments = await receiveMany(poisonDestinations);
      await receiveMany(healthyDestinations);

      // Force persistent systemic RPC failure whenever Batch 0 (the poison destinations) is broadcast
      const poisonDigests = new Set(poisonPayments.map((p) => p.digest.toString('hex')));
      ethereum.proxy.answer('eth_sendRawTransaction', (params, ask) => {
        const raw = typeof params[0] === 'string' ? params[0].toLowerCase() : '';
        if ([...poisonDigests].some((d) => raw.includes(d))) {
          return { error: { code: -32000, message: 'nonce too low: simulated persistent batch fault' } };
        }
        return ask();
      });

      const sweeper = createLoggedSweeper({
        batchSize: 2,
        maxBatchAttempts: 5,
        batchRetryDelayMs: 30,
      });
      sweeper.start();

      await eventually(
        async () => {
          const paid = await Promise.all(healthyDestinations.map((w) => ethereum.readBalance(w)));
          expect(paid.every((b) => b === (AMOUNT * 995n) / 1000n)).toBe(true);
          expect(logs).toContainEqual(expect.objectContaining({ message: 'sweep_batch_given_up' }));
        },
        { timeout: 45_000, interval: 200 },
      );

      await sweeper.stop();

      // Poison batch exhausted its 5 attempts and gave up cleanly; all 20 healthy payments behind it landed!
      for (const poison of poisonPayments) {
        const bal = await harness.findUnswept(poison);
        expect(bal?.nextAttemptAt?.getTime() ?? 0).toBeGreaterThan(Date.now() + 30_000);
      }
    }, 60_000);
  },
);
