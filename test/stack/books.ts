import { isDeepStrictEqual } from 'node:util';
import type { Payment } from '@zkpay/sdk';
import type { Coin } from './local-chain.js';
import type { Order, Shop, Webhook } from './shop.js';
import type { Story } from './stories.js';

type Totals = Record<Coin, bigint>;

interface Books {
  readonly arrived: Totals;
  readonly forwarded: Totals;
}

export function listWronglyShown({ orders }: Shop, shown: readonly Payment[]): string[] {
  const byId = new Map(shown.map((payment) => [payment.id, payment]));
  return [...orders].flatMap(([id, order]) => {
    const { status, settlement_status: settlement } = byId.get(id) ?? {};
    return status === order.story.status && settlement === order.story.settlement
      ? []
      : [`${nameOf(order)}: ${String(status)}, ${String(settlement)}`];
  });
}

export function listWronglyReported({ orders, webhooks }: Shop): string[] {
  const received = Map.groupBy(webhooks, ({ event }) => event.data.payment?.id);
  return [...orders].flatMap(([id, order]) => {
    const books = booksOf(received.get(id) ?? []);
    return isDeepStrictEqual(books, expectedBooks(order.story))
      ? []
      : [`${nameOf(order)}: ${show(books)}`];
  });
}

export function paymentInLatestWebhook({ webhooks }: Shop, id: string) {
  return webhooks
    .flatMap(({ event }) => (event.data.payment?.id === id ? [event.data.payment] : []))
    .toSorted((a, b) => b.sequence - a.sequence)
    .at(0);
}

export function coinOf(asset: string): Coin {
  return asset.includes('/slip44:') ? 'native' : 'USDC';
}

function booksOf(webhooks: readonly Webhook[]): Books {
  const arrived = new Map<string, readonly [Coin, bigint]>();
  const forwarded = new Map<string, readonly [Coin, bigint]>();
  for (const { event } of webhooks) {
    const { transfer, settlement } = event.data as {
      transfer?: { tx_hash: string; source: string; asset: string; amount: string };
      settlement?: { asset: string; merchant_amount: string; fee_amount: string };
    };
    if (transfer !== undefined && event.type !== 'payment.seen') {
      const { tx_hash: hash, source, asset, amount } = transfer;
      arrived.set(`${hash} ${source}`, [coinOf(asset), BigInt(amount)]);
    }
    if (settlement !== undefined) {
      const { asset, merchant_amount: merchant, fee_amount: fee } = settlement;
      forwarded.set(event.id, [coinOf(asset), BigInt(merchant) + BigInt(fee)]);
    }
  }
  return { arrived: totalOf(arrived.values()), forwarded: totalOf(forwarded.values()) };
}

function expectedBooks({ visits, status }: Story): Books {
  const reported = status === 'below_minimum' ? [] : visits.flat();
  const total = totalOf(reported.map(({ coin, amount }) => [coin, amount] as const));
  return { arrived: total, forwarded: total };
}

function totalOf(amounts: Iterable<readonly [Coin, bigint]>): Totals {
  const totals = { USDC: 0n, native: 0n };
  for (const [coin, amount] of amounts) totals[coin] += amount;
  return totals;
}

function nameOf({ chain, story }: Order): string {
  return `${chain.nativeSymbol}, ${story.name}`;
}

function show({ arrived, forwarded }: Books): string {
  return `${String(arrived.USDC)} USDC and ${String(arrived.native)} own coins arrived, ${String(forwarded.USDC)} and ${String(forwarded.native)} forwarded`;
}
