import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ETH,
  USDC,
  arrivalAt,
  insertPayment,
  operatorTxOf,
  recordTransfers,
  refusalOf,
  sweepOf,
} from '../../../test/payments.js';
import { openEmptyDatabase } from '../../../test/stores.js';
import {
  OperatorTxEntity,
  UnsweptBalanceEntity,
  type PaymentEntity,
  type TransferEntity,
} from './index.js';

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
  const refusal = (): Change => refusalOf(payment);

  async function balances({ digest } = payment): Promise<Record<string, string>> {
    const rows = await dataSource.getRepository(UnsweptBalanceEntity).findBy({ digest });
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
  ])('leave out money that %s', async (_, change) => {
    await record(arrival(change));

    expect(await balances()).toEqual({});
  });

  it('are gone once everything was swept, the fee included', async () => {
    await record(arrival(), sweep({ amount: '99', feeAmount: '1' }));

    expect(await balances()).toEqual({});
  });

  it('leaves zero rows when direct pay and settlement arrive in the same block', async () => {
    await recordTransfers(
      dataSource,
      payment,
      arrival({ amount: '1000', blockNumber: '1010' }),
      sweep({ amount: '995', feeAmount: '5', blockNumber: '1010' }),
    );

    expect(await balances()).toEqual({});
  });

  it('keep what a sweep left behind', async () => {
    await record(arrival({ amount: '130' }), sweep());

    expect(await balances()).toEqual({ [USDC]: '30' });
  });

  it('stay when the destination refused the money', async () => {
    await record(arrival(), refusal());

    expect(await balances()).toEqual({ [USDC]: '100' });
  });

  it('are gone when a sweep moved the money in the block of its refusal', async () => {
    await record(arrival(), refusal(), sweep());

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

  describe('when they are swept next', () => {
    const IN_AN_HOUR = `now() + interval '1 hour'`;

    const update = (values: string): Promise<unknown> =>
      dataSource.query(`UPDATE unswept_balances SET ${values} WHERE digest = $1`, [payment.digest]);

    const readSchedule = async (): Promise<unknown> => {
      const [schedule] = await dataSource.query<unknown[]>(
        `SELECT amount::int, attempts, last_error, next_attempt_at <= now() AS is_due,
                waiting_since > now() - interval '1 minute' AS is_new
         FROM unswept_balances WHERE digest = $1`,
        [payment.digest],
      );
      return schedule;
    };

    it('is at once after money arrived', async () => {
      await record(arrival());

      expect(await readSchedule()).toEqual({
        amount: 100,
        attempts: 0,
        last_error: null,
        is_due: true,
        is_new: true,
      });
    });

    it('is at once when more money arrives before a try failed', async () => {
      await record(arrival());
      await update(`next_attempt_at = ${IN_AN_HOUR}, waiting_since = now() - interval '1 day'`);

      await record(arrival({ blockNumber: '1001' }));

      expect(await readSchedule()).toMatchObject({ amount: 200, is_due: true, is_new: true });
    });

    it.each([
      ['between two tries', IN_AN_HOUR, false],
      ['after the last try', 'NULL', null],
    ])('stays as it was when money arrives %s, as anyone can send dust', async (_, next, isDue) => {
      await record(arrival());
      await update(
        `attempts = 1, last_error = 'reverted', next_attempt_at = ${next},
         waiting_since = now() - interval '1 day'`,
      );

      await record(arrival({ blockNumber: '1001', amount: '1' }));

      expect(await readSchedule()).toEqual({
        amount: 101,
        attempts: 1,
        last_error: 'reverted',
        is_due: isDue,
        is_new: false,
      });
    });

    it('starts over after a sweep that left something behind', async () => {
      await record(arrival({ amount: '130' }));
      await update(
        `attempts = 3, last_error = 'reverted', next_attempt_at = NULL,
         waiting_since = now() - interval '1 day'`,
      );

      await record(sweep());

      expect(await readSchedule()).toEqual({
        amount: 30,
        attempts: 0,
        last_error: null,
        is_due: true,
        is_new: true,
      });
    });

    it('stays as it was when the destination refused the money', async () => {
      await record(arrival());
      await update(`attempts = 1, last_error = 'refused', next_attempt_at = ${IN_AN_HOUR}`);

      await record(refusal());

      expect(await readSchedule()).toMatchObject({ amount: 100, attempts: 1, is_due: false });
    });
  });

  it('stay until our transaction that emptied them is settled', async () => {
    await record(arrival());
    const operatorTx = await dataSource
      .getRepository(OperatorTxEntity)
      .save(operatorTxOf(payment, { status: 'broadcast' }));
    await dataSource
      .getRepository(UnsweptBalanceEntity)
      .update({ digest: payment.digest }, { operatorTxId: operatorTx.id });

    await record(sweep());

    expect(await balances()).toEqual({ [USDC]: '0' });
  });

  it('are the same whatever order the blocks become final in', async () => {
    const random = randomNumbers(20_261_225);
    const payments = await Promise.all(
      Array.from({ length: 60 }, () =>
        insertPayment(dataSource, { kind: 'per_customer', amount: null }),
      ),
    );
    const rounds = payments.map((target) => {
      const history = randomHistory(random, target);
      return { target, history, shuffled: shuffle(history, random) };
    });

    await Promise.all(
      rounds.map(async ({ target, history, shuffled }) => {
        for (const transfer of shuffled) await recordTransfers(dataSource, target, transfer);

        const expected = replay(history);
        expect(await balances(target), JSON.stringify(history)).toEqual(
          expected === 0n ? {} : { [USDC]: expected.toString(10) },
        );
      }),
    );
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

function randomHistory(random: () => number, payment: PaymentEntity): Change[] {
  return Array.from({ length: 1 + Math.floor(random() * 12) }, (_, index) => {
    const block = Math.floor(index / 2);
    const change = {
      amount: String(1 + Math.floor(random() * 50)),
      blockNumber: String(1_000 + block),
      blockTime: new Date(Date.UTC(2026, 0, 1, 0, 0, block)),
    };
    return random() < 0.6 ? arrivalAt(payment, change) : sweepOf(payment, change);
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
