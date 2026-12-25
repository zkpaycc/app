import type { Coin, LocalChain } from './local-chain.js';

const USDC = 1_000_000n;

interface Payment {
  readonly coin: Coin;
  readonly amount: bigint;
}

export interface Story {
  readonly name: string;
  readonly price: { readonly coin: Coin; readonly amount?: bigint };
  /** The next visit comes when everything from the one before was forwarded. */
  readonly visits: readonly (readonly Payment[])[];
  readonly status: string;
  readonly settlement: string;
}

interface CommonStory extends Story {
  readonly percentOfCustomers: number;
}

const usdc = (amount: bigint): Payment => ({ coin: 'USDC', amount });

const storiesWith = (native: Payment): readonly CommonStory[] => [
  {
    name: 'pays the price',
    percentOfCustomers: 70,
    price: usdc(25n * USDC),
    visits: [[usdc(25n * USDC)]],
    status: 'paid',
    settlement: 'forwarded',
  },
  {
    name: "pays the price in the chain's own coin",
    percentOfCustomers: 8,
    price: native,
    visits: [[native]],
    status: 'paid',
    settlement: 'forwarded',
  },
  {
    name: 'pays in two parts',
    percentOfCustomers: 5,
    price: usdc(25n * USDC),
    visits: [[usdc(10n * USDC)], [usdc(15n * USDC)]],
    status: 'paid',
    settlement: 'forwarded',
  },
  {
    name: 'pays too much',
    percentOfCustomers: 4,
    price: usdc(25n * USDC),
    visits: [[usdc(30n * USDC + 1n)]],
    status: 'overpaid',
    settlement: 'forwarded',
  },
  {
    name: 'pays twice',
    percentOfCustomers: 3,
    price: usdc(25n * USDC),
    visits: [[usdc(25n * USDC)], [usdc(25n * USDC)]],
    status: 'overpaid',
    settlement: 'forwarded',
  },
  {
    name: 'pays too little to forward',
    percentOfCustomers: 2,
    price: usdc(25n * USDC),
    visits: [[usdc(USDC / 2n)]],
    status: 'below_minimum',
    settlement: 'none',
  },
  {
    name: "sends the chain's own coin instead of USDC",
    percentOfCustomers: 2,
    price: usdc(25n * USDC),
    visits: [[native]],
    status: 'wrong_asset',
    settlement: 'none',
  },
  {
    name: 'donates three times',
    percentOfCustomers: 2,
    price: { coin: 'USDC' },
    visits: [[usdc(5n * USDC), usdc(1n * USDC), usdc(20n * USDC)]],
    status: 'arrivals',
    settlement: 'forwarded',
  },
  {
    name: 'never pays',
    percentOfCustomers: 4,
    price: usdc(25n * USDC),
    visits: [],
    status: 'waiting',
    settlement: 'none',
  },
];

export function storyOf(customer: number, { nativePrice }: LocalChain): Story {
  // Spreads the rare stories over every hundred customers, in the same way each time.
  const position = (customer * 37) % 100;
  let upTo = 0;
  for (const { percentOfCustomers, ...story } of storiesWith({ coin: 'native', amount: nativePrice })) {
    upTo += percentOfCustomers;
    if (position < upTo) return story;
  }
  throw new Error('The stories do not add up to 100 percent');
}
