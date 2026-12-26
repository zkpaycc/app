import { createHash } from 'node:crypto';
import type { PaymentLookup, WatchedPayment } from '../apps/monitor/src/families/adapter.js';

export function watchedPayment(
  network: string,
  address: string,
  change: Partial<WatchedPayment> = {},
): WatchedPayment {
  return {
    digest: createHash('sha256').update(address).digest(),
    network,
    asset: `${network}/any`,
    address,
    addressBytes: Buffer.from(address),
    ...change,
  };
}

/** Knows the given payments, all of them registered long ago. */
export function lookupOf(...payments: readonly WatchedPayment[]): PaymentLookup {
  return {
    byAddress(addresses) {
      const wanted = new Set(addresses);
      const found = payments.filter(({ address }) => wanted.has(address));
      return Promise.resolve(new Map(found.map((payment) => [payment.address, payment])));
    },
    addressPages: async function* (createdSince) {
      const isFirstLoad = createdSince.getTime() === 0;
      yield await Promise.resolve(isFirstLoad ? payments.map(({ address }) => address) : []);
    },
  };
}
