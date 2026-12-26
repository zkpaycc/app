import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ETH,
  NETWORK,
  USDC,
  arrivalAt,
  insertPayment,
  openEmptyDatabase,
  recordTransfers,
  sweepOf,
} from '../../../test/payments.js';
import { UnsweptBalanceEntity, type PaymentEntity, type TransferEntity } from './index.js';

type Change = Partial<TransferEntity>;

describe('the balances that wait to be swept', () => {
  let dataSource: DataSource;
  let payment: PaymentEntity;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    payment = await insertPayment(dataSource);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  /** Saves transfers one after the other, so the last one becomes final last. */
  async function record(...transfers: readonly Change[]): Promise<void> {
    for (const transfer of transfers) await recordTransfers(dataSource, payment, transfer);
  }

  const arrival = (change?: Change): Change => arrivalAt(payment, change);
  const sweep = (change?: Change): Change => sweepOf(payment, change);

  async function balances(): Promise<Record<string, string>> {
    const rows = await dataSource
      .getRepository(UnsweptBalanceEntity)
      .findBy({ digest: payment.digest });
    return Object.fromEntries(rows.map(({ asset, amount }) => [asset, amount]));
  }

  it('add up what arrived in each asset', async () => {
    await record(
      arrival({ amount: '100' }),
      arrival({ amount: '20' }),
      arrival({ amount: '7', asset: ETH, match: 'wrong_asset' }),
    );

    expect(await balances()).toEqual({ [USDC]: '120', [ETH]: '7' });
  });

  it.each<[string, Change]>([
    ['is not final yet', { status: 'detected' }],
    ['was dropped by a reorg', { status: 'dropped' }],
    ['arrived on another network', { network: 'eip155:1', match: 'wrong_network' }],
    ['was moved by a sweep', { match: 'internal' }],
  ])('leave out money that %s', async (_, change) => {
    await record(arrival(change));

    expect(await balances()).toEqual({});
  });

  it('are gone once everything was swept, the fee included', async () => {
    await record(arrival(), sweep({ amount: '99', feeAmount: '1' }));

    expect(await balances()).toEqual({});
  });

  it('keep what a sweep left behind', async () => {
    await record(arrival({ amount: '130' }), sweep());

    expect(await balances()).toEqual({ [USDC]: '30' });
  });

  it('stay when the destination refused the money', async () => {
    await record(arrival(), sweep({ match: 'deferred', amount: '100', feeAmount: '0' }));

    expect(await balances()).toEqual({ [USDC]: '100' });
  });

  it('are gone when a sweep moved the money in the block of its refusal', async () => {
    const refusal = sweep({ match: 'deferred', amount: '100', feeAmount: '0' });
    await record(arrival(), refusal, sweep());

    expect(await balances()).toEqual({});
  });

  it('count money in full that comes after a sweep of money nobody recorded', async () => {
    await record(
      arrival(),
      sweep({ amount: '495', feeAmount: '5' }),
      arrival({ blockNumber: '1002', amount: '30' }),
    );

    expect(await balances()).toEqual({ [USDC]: '30' });
  });

  it('leave out money whose sweep became final first', async () => {
    await record(
      arrival({ amount: '60' }),
      sweep({ blockNumber: '1005' }),
      arrival({ amount: '40', blockNumber: '1003' }),
    );

    expect(await balances()).toEqual({});
  });

  it('are the same whatever order the blocks become final in', async () => {
    const random = randomNumbers(20_261_225);
    for (let round = 0; round < 60; round += 1) {
      payment = await insertPayment(dataSource, { kind: 'reusable', amount: null });
      const history = randomHistory(random, { arrival, sweep });
      const expected = replay(history);

      await record(...shuffle(history, random));

      expect(await balances(), JSON.stringify(history)).toEqual(
        expected === 0n ? {} : { [USDC]: expected.toString(10) },
      );
    }
  });
});

/** What is left when blocks are taken in the order of the chain, arrivals before sweeps. */
function replay(history: readonly Change[]): bigint {
  const position = ({ blockNumber, direction }: Change): number =>
    2 * Number(blockNumber) + (direction === 'in' ? 0 : 1);
  return history
    .toSorted((a, b) => position(a) - position(b))
    .reduce((balance, { direction, amount, feeAmount }) => {
      const moved = BigInt(amount ?? 0) + BigInt(feeAmount ?? 0);
      if (direction === 'in') return balance + moved;
      return balance > moved ? balance - moved : 0n;
    }, 0n);
}

function randomHistory(
  random: () => number,
  create: { arrival: (change: Change) => Change; sweep: (change: Change) => Change },
): Change[] {
  return Array.from({ length: 1 + Math.floor(random() * 12) }, (_, index) => {
    const block = Math.floor(index / 2);
    const change = {
      amount: String(1 + Math.floor(random() * 50)),
      blockNumber: String(1_000 + block),
      blockTime: new Date(Date.UTC(2026, 0, 1, 0, 0, block)),
    };
    return random() < 0.6
      ? create.arrival({ ...change, network: NETWORK })
      : create.sweep({ ...change, feeAmount: '1' });
  });
}

function shuffle<T>(items: readonly T[], random: () => number): T[] {
  return items
    .map((item) => ({ item, position: random() }))
    .sort((a, b) => a.position - b.position)
    .map(({ item }) => item);
}

function randomNumbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}
