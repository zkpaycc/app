import { setTimeout as sleep } from 'node:timers/promises';
import type { Payment } from '@zkpay/sdk';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { haveAccidents } from './accidents.js';
import { call } from './api.js';
import { coinOf, listWronglyReported, listWronglyShown, paymentInLatestWebhook } from './books.js';
import { serveCustomers } from './busy-day.js';
import { liveUpdateDelays, readEvents, webhookDelays, type PaymentEvent } from './delays.js';
import type { Coin } from './local-chain.js';
import { during, type Phase } from './phases.js';
import {
  p95,
  reportCalls,
  reportComplaints,
  reportDelays,
  reportFailures,
  reportMemory,
} from './report.js';
import type { Shop } from './shop.js';
import { Stack } from './stack.js';

const SHOPS = 10;
/** Each is worth three webhooks. The live settings send 18 a second, and need room to catch up. */
const CUSTOMERS_PER_SECOND = Number(process.env['STACK_CUSTOMERS_PER_SECOND'] ?? 3);
const COINS: readonly Coin[] = ['USDC', 'native'];
const LOOKS_AGAIN_AFTER_MS = 2_000;

/** At four a second. */
const forwardedWithinMs = (payments: number): number => 60_000 + payments * 250;

/** Each try comes after twice as long as the one before, so the next can be that far away. */
const toldAgainWithinMs = (awayForMs: number): number => 40_000 + awayForMs * 1.5;

describe('a busy day with accidents', () => {
  let stack: Stack;
  let shops: Shop[];
  let listening: Shop[];
  let alwaysOpen: Shop[] = [];
  const phases: Phase[] = [];
  let turnedAway: unknown[];
  let payments: Map<Shop, Payment[]>;
  let events: readonly PaymentEvent[] = [];
  const delaysOf = {
    webhooks: () =>
      webhookDelays(
        events,
        alwaysOpen.flatMap(({ webhooks }) => webhooks),
      ),
    'live updates': () => liveUpdateDelays(events, stack.liveUpdates),
  };

  beforeAll(async () => {
    stack = await Stack.start();
    return async () => {
      try {
        printReport();
      } finally {
        await stack.stop();
      }
    };
  });

  beforeAll(async () => {
    shops = await Promise.all(Array.from({ length: SHOPS }, () => stack.openShop()));
    const [hanging, closed, ...others] = shops;
    alwaysOpen = others;
    if (hanging === undefined || closed === undefined) throw new Error('Open more shops');
    hanging.serverIs = 'hangs';
    closed.serverIs = 'closed';
    listening = [closed, ...others];

    const openedAt = Date.now();
    try {
      await liveThroughTheDay(closed, openedAt);
    } finally {
      events = await readEvents(stack.dataSource, openedAt);
    }
  }, 3_600_000);

  it('serves every customer', () => {
    expect(turnedAway).toEqual([]);
  });

  it('knows exactly the payments that the shops know', () => {
    for (const shop of shops) {
      const sold = [...shop.orders].map(([id, { reference }]) => `${id} ${reference}`);
      const shown = shownTo(shop).map(({ id, owner }) => `${id} ${String(owner?.reference_id)}`);
      expect(shown.toSorted()).toEqual(sold.toSorted());
    }
  });

  it('ends every payment as its customer paid it', () => {
    expect(shops.flatMap((shop) => listWronglyShown(shop, shownTo(shop)))).toEqual([]);
  });

  it.each(COINS)('shows every forward of %s as it happened on the chain', async (coin) => {
    for (const chain of stack.chains) {
      let fees = 0n;
      for (const shop of shops) {
        const forwards = forwardsOf(shop).filter(
          ({ asset }) => asset.startsWith(`${chain.network}/`) && coinOf(asset) === coin,
        );
        expect(await chain.balanceOf(shop.wallets.get(chain) ?? '', coin), chain.network).toBe(
          sum(forwards.map(({ merchant_amount: amount }) => amount)),
        );
        fees += sum(forwards.map(({ fee_amount: amount }) => amount));
      }
      expect(await chain.readFeesSinceStart(coin), chain.network).toBe(fees);
    }
  });

  it('takes half a percent of each forward, rounded up', () => {
    for (const { merchant_amount: merchant, fee_amount: fee } of shops.flatMap(forwardsOf)) {
      expect(BigInt(fee)).toBe((BigInt(merchant) + BigInt(fee) + 199n) / 200n);
    }
  });

  it('tells a shop about each transfer and each forward, also those that it missed', () => {
    expect(listening.flatMap(listWronglyReported)).toEqual([]);
  });

  it('tells a shop in the end what the API shows', () => {
    for (const shop of listening) {
      for (const { id, status, settlement_status: settlement } of shownTo(shop)) {
        if (settlement !== 'forwarded') continue;
        expect(paymentInLatestWebhook(shop, id)).toMatchObject({ status, settlement_status: settlement });
      }
    }
  });

  it('sends no webhook that a shop has to refuse', () => {
    expect(listening.flatMap(({ refused }) => refused)).toEqual([]);
  });

  describe.each(['quiet', 'quiet again'])('while it is %s', (phase) => {
    it.each([
      ['POST /v2/payments', 300],
      ['GET /v2/payments/{id}', 100],
    ])('answers 95 of 100 calls to %s within %i ms', (call, limit) => {
      const answers = during(phases, phase, stack.answers).filter((answer) => answer.call === call);
      expect(p95(answers.map(({ tookMs }) => tookMs))).toBeLessThan(limit);
    });

    it.each(Object.entries(delaysOf))('delivers 95 of 100 %s within a second', (_news, delays) => {
      const quiet = during(phases, phase, delays());
      expect(p95(quiet.map(({ tookMs }) => tookMs))).toBeLessThan(1_000);
    });

    it('has nothing to complain about', () => {
      expect(during(phases, phase, stack.complaints)).toEqual([]);
    });
  });

  it('stays within the memory that production gives it', () => {
    for (const { name, mostMemoryMb, memoryMb } of stack.processes) {
      expect(mostMemoryMb, name).toBeLessThan(memoryMb);
    }
  });

  it('writes no secret into its logs', () => {
    const logs = stack.processes.flatMap(({ log }) => log).join('\n');
    const secrets = [...stack.secrets, ...shops.flatMap((shop) => shop.secrets)];
    expect(secrets.filter((secret) => logs.includes(secret))).toEqual([]);
  });

  it('also forwards what somebody sells with plain HTTP calls and no account', async () => {
    for (const chain of stack.chains) {
      const amount = chain.nativePrice;
      const destination = await chain.createWallet();
      const { id, deposit_address: to } = await call<Payment>(stack.publicApi, '/v2/payments', {
        body: { network: chain.network, asset: chain.nativeSymbol, amount: String(amount), destination },
      });
      await chain.pay({ to, coin: 'native', amount });

      await vi.waitFor(
        async () => {
          const payment = await call(stack.publicApi, `/v2/payments/${id}`);
          expect(payment).toMatchObject({ status: 'paid', settlement_status: 'forwarded' });
        },
        { timeout: 60_000, interval: 500 },
      );
      const fee = (amount + 199n) / 200n;
      expect(await chain.balanceOf(destination, 'native'), chain.network).toBe(amount - fee);
    }
  });

  async function liveThroughTheDay(closed: Shop, openedAt: number): Promise<void> {
    const closing = new AbortController();
    const served = serveCustomers(stack.chains, shops, {
      customersPerSecond: CUSTOMERS_PER_SECOND,
      closingTime: closing.signal,
    });
    try {
      await haveAccidents(stack, phases);
    } finally {
      closing.abort();
    }
    turnedAway = await served;
    closed.serverIs = 'works';
    const awayForMs = Date.now() - openedAt;

    const sold = shops.reduce((count, { orders }) => count + orders.size, 0);
    await waitAtMost(forwardedWithinMs(sold), async () => {
      payments = new Map(
        await Promise.all(shops.map(async (shop) => [shop, await listAll(shop)] as const)),
      );
      return shops.every((shop) => listWronglyShown(shop, shownTo(shop)).length === 0);
    });
    await waitAtMost(toldAgainWithinMs(awayForMs), () =>
      listening.every((shop) => listWronglyReported(shop).length === 0),
    );
  }

  function printReport(): void {
    console.table(reportCalls(stack.answers, phases));
    for (const [news, delays] of Object.entries(delaysOf)) {
      console.log(news);
      console.table(reportDelays(delays(), phases));
    }
    console.table(reportFailures(stack.answers));
    console.log(reportComplaints(stack.complaints, phases));
    console.table(reportMemory(stack.processes));
  }

  function shownTo(shop: Shop): readonly Payment[] {
    return payments.get(shop) ?? [];
  }

  function forwardsOf(shop: Shop) {
    return shownTo(shop).flatMap(({ settlements }) => settlements);
  }
});

async function waitAtMost(limitMs: number, isDone: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + limitMs;
  while (!(await isDone()) && Date.now() < end) await sleep(LOOKS_AGAIN_AFTER_MS);
}

async function listAll(shop: Shop): Promise<Payment[]> {
  const all: Payment[] = [];
  let cursor: string | null | undefined;
  while (cursor !== null) {
    const page = await shop.zkpay.listPayments({ limit: 100, ...(cursor ? { cursor } : {}) });
    all.push(...page.data);
    cursor = page.nextCursor;
  }
  return all;
}

function sum(amounts: readonly string[]): bigint {
  return amounts.reduce((total, amount) => total + BigInt(amount), 0n);
}
