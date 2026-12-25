import { setTimeout as sleep } from 'node:timers/promises';
import type { LocalChain } from './local-chain.js';
import type { Shop } from './shop.js';
import { storyOf } from './stories.js';

const LOOKS_AGAIN_AFTER_MS = 3_000;
const GIVES_UP_AFTER_MS = 120_000;

export interface Day {
  readonly customersPerSecond: number;
  /** Those who are served by then can still pay. */
  readonly closingTime: AbortSignal;
}

/** Returns why customers were turned away. */
export async function serveCustomers(
  chains: readonly LocalChain[],
  shops: readonly Shop[],
  { customersPerSecond, closingTime }: Day,
): Promise<unknown[]> {
  const problems: unknown[] = [];
  const visits: Promise<void>[] = [];
  const openedAt = Date.now();
  while (!closingTime.aborted) {
    const customer = visits.length;
    const visit = serve(pick(chains, customer), pick(shops, customer), customer);
    visits.push(
      visit.catch((problem: unknown) => {
        problems.push(problem);
      }),
    );
    const nextOneAt = openedAt + (visits.length / customersPerSecond) * 1_000;
    await sleep(Math.max(0, nextOneAt - Date.now()));
  }
  await Promise.all(visits);
  return problems;
}

async function serve(chain: LocalChain, shop: Shop, customer: number): Promise<void> {
  const story = storyOf(customer, chain);
  const { id, depositAddress } = await shop.sell({ chain, story });
  for (const [index, payments] of story.visits.entries()) {
    if (index > 0) await waitUntil(shop, id, 'settlement_status', 'forwarded');
    await Promise.all(payments.map((payment) => chain.pay({ to: depositAddress, ...payment })));
  }
  await waitUntil(shop, id, 'status', story.status);
}

async function waitUntil(
  shop: Shop,
  id: string,
  field: 'status' | 'settlement_status',
  expected: string,
): Promise<void> {
  const givesUpAt = Date.now() + GIVES_UP_AFTER_MS;
  for (;;) {
    const { [field]: shown } = await shop.zkpay.getPayment(id);
    if (shown === expected) return;
    if (Date.now() > givesUpAt) throw new Error(`${field} of ${id} is ${shown}, not ${expected}`);
    await sleep(LOOKS_AGAIN_AFTER_MS);
  }
}

function pick<Item>(items: readonly Item[], turn: number): Item {
  const item = items[turn % items.length];
  if (item === undefined) throw new Error('There is nothing to pick from');
  return item;
}
