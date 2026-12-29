import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ETH,
  arrivalAt,
  insertPayment,
  operatorTxOf,
  recordTransfers,
  refusalOf,
  sweepOf,
} from '../../../test/payments.js';
import { countReadRows } from '../../../test/read-rows.js';
import { openEmptyDatabase } from '../../../test/stores.js';
import { countWakeUps } from '../../../test/wake-ups.js';
import {
  EventEntity,
  OperatorTxEntity,
  PaymentEntity,
  TransferEntity,
  UnsweptBalanceEntity,
  applyTransitions,
  lockPayments,
} from './index.js';

const QUOTE_END = new Date('2026-01-01T00:00:00Z');
const AFTER_QUOTE_END = new Date('2026-01-01T00:00:01Z');

describe('applyTransitions', () => {
  let dataSource: DataSource;
  let payment: PaymentEntity;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    payment = await insertPayment(dataSource, { quoteExpiry: QUOTE_END });
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const arrive = (change?: Partial<TransferEntity>): Promise<void> =>
    recordTransfers(dataSource, payment, arrivalAt(payment, change));

  const sweep = (change?: Partial<TransferEntity>): Promise<void> =>
    recordTransfers(dataSource, payment, sweepOf(payment, change));

  const refuse = (change?: Partial<TransferEntity>): Promise<void> =>
    recordTransfers(dataSource, payment, refusalOf(payment, change));

  const reload = ({ digest } = payment): Promise<PaymentEntity> =>
    dataSource.getRepository(PaymentEntity).findOneByOrFail({ digest });

  const listEvents = ({ digest } = payment): Promise<EventEntity[]> =>
    dataSource.getRepository(EventEntity).find({ where: { digest }, order: { seq: 'ASC' } });

  const listEventTypes = async (): Promise<string[]> =>
    (await listEvents()).map(({ type }) => type);

  const insertPayments = (count: number): Promise<PaymentEntity[]> =>
    Promise.all(Array.from({ length: count }, () => insertPayment(dataSource)));

  async function settle(status: 'confirmed' | 'dropped'): Promise<void> {
    await dataSource.transaction(async (manager) => {
      const pending = await manager.findOneByOrFail(TransferEntity, {
        digest: payment.digest,
        status: 'detected',
      });
      await applyTransitions(
        manager,
        [payment.digest],
        [await manager.save(Object.assign(pending, { status }))],
      );
    });
  }

  describe('the state it saves', () => {
    it('follows a transfer from its first sight to its final block', async () => {
      await arrive({ status: 'detected' });
      expect(await reload()).toMatchObject({
        status: 'seen',
        receivedPending: '100',
        receivedConfirmed: '0',
        paidAt: null,
      });

      await settle('confirmed');

      expect(await reload()).toMatchObject({
        status: 'paid',
        receivedPending: '0',
        receivedConfirmed: '100',
        paidAt: QUOTE_END,
      });
    });

    it('goes back when a reorg drops the transfer', async () => {
      await arrive({ status: 'detected' });
      await settle('dropped');

      expect(await reload()).toMatchObject({ status: 'waiting', receivedPending: '0' });
    });

    it('hands an arrival over when it pays another payment after a reorg', async () => {
      const other = await insertPayment(dataSource);
      await arrive({ status: 'detected', amount: '5' });
      await arrive({ status: 'detected', amount: '7' });

      await dataSource.transaction(async (manager) => {
        const { digest } = payment;
        const arrival = await manager.findOneByOrFail(TransferEntity, { digest, amount: '5' });
        const moved = await manager.save(Object.assign(arrival, { digest: other.digest }));
        await applyTransitions(manager, [digest, other.digest], [moved]);
      });

      expect(await reload()).toMatchObject({ status: 'seen', receivedPending: '7' });
      expect(await reload(other)).toMatchObject({ status: 'seen', receivedPending: '5' });
    });

    it('adds up arrivals, and is late when they completed the payment after the quote', async () => {
      await arrive({ amount: '40' });
      await arrive({ amount: '60', blockTime: AFTER_QUOTE_END });

      expect(await reload()).toMatchObject({
        status: 'paid_late',
        exceptions: ['late'],
        receivedConfirmed: '100',
        receivedInTime: '40',
        paidAt: AFTER_QUOTE_END,
      });
    });

    const first = { amount: '40', blockTime: QUOTE_END };
    const completing = { amount: '60', blockTime: AFTER_QUOTE_END };
    const extra = { amount: '100', blockTime: new Date('2026-01-01T00:00:02Z') };

    it.each([
      [first, completing, extra],
      [first, extra, completing],
      [completing, first, extra],
      [completing, extra, first],
      [extra, first, completing],
      [extra, completing, first],
    ])('has the time of the block that completed it, also when %j is final before %j and %j', async (...arrivals) => {
      for (const arrival of arrivals) await arrive(arrival);

      expect(await reload()).toMatchObject({
        receivedConfirmed: '200',
        paidAt: completing.blockTime,
      });
    });

    it('is not completed by a wrong asset, or by what is not final yet', async () => {
      const later = { amount: '100', blockTime: AFTER_QUOTE_END };
      await arrive({ ...later, asset: ETH, match: 'wrong_asset' });
      await arrive({ ...later, status: 'detected' });
      await arrive();

      expect(await reload()).toMatchObject({ receivedConfirmed: '100', paidAt: QUOTE_END });
    });

    it('counts a wrong asset only once it is final, and never as received', async () => {
      await arrive({ status: 'detected', asset: ETH, match: 'wrong_asset' });
      expect(await reload()).toMatchObject({
        status: 'waiting',
        receivedPending: '0',
        exceptions: [],
      });

      await settle('confirmed');

      expect(await reload()).toMatchObject({
        status: 'wrong_asset',
        receivedConfirmed: '0',
        exceptions: ['wrong_asset'],
      });
    });

    it('remembers a wrong asset after the right one arrived', async () => {
      await arrive({ asset: ETH, match: 'wrong_asset' });
      await arrive();

      expect(await reload()).toMatchObject({ status: 'paid', exceptions: ['wrong_asset'] });
    });

    it('is forwarded once a sweep took everything', async () => {
      await arrive();
      expect(await reload()).toMatchObject({ settlementStatus: 'none' });

      await sweep();

      expect(await reload()).toMatchObject({ settlementStatus: 'forwarded' });
    });

    it('is forwarded even if a wrong asset still waits', async () => {
      await arrive({ asset: ETH, match: 'wrong_asset' });
      await arrive();
      await sweep();

      expect(await reload()).toMatchObject({ settlementStatus: 'forwarded' });
    });

    it('is held while the destination refuses the money', async () => {
      await arrive();
      await refuse();
      expect(await reload()).toMatchObject({ status: 'held', settlementStatus: 'held' });

      await sweep({ blockNumber: '1002' });

      expect(await reload()).toMatchObject({ status: 'paid', settlementStatus: 'forwarded' });
    });

    it('is held although the money that was refused is not final yet', async () => {
      await sweep({ match: 'deferred', amount: '100', feeAmount: '0' });

      expect(await reload()).toMatchObject({ status: 'held', receivedConfirmed: '0' });
    });

    it('is held when a sweep left money behind in the block of its refusal', async () => {
      await arrive({ amount: '130' });
      await sweep();
      await sweep({ match: 'deferred', amount: '30', feeAmount: '0' });

      expect(await reload()).toMatchObject({ status: 'held', settlementStatus: 'held' });
    });

    describe('while the money is still in the deposit', () => {
      beforeEach(async () => {
        await arrive();
      });

      async function changeBalance(change: Partial<UnsweptBalanceEntity>): Promise<void> {
        const { digest } = payment;
        await dataSource.getRepository(UnsweptBalanceEntity).update({ digest }, change);
        await dataSource.transaction((manager) => applyTransitions(manager, [digest]));
      }

      async function signSweep(): Promise<string> {
        const { id } = await dataSource
          .getRepository(OperatorTxEntity)
          .save(operatorTxOf(payment));
        await changeBalance({ operatorTxId: id });
        return id;
      }

      async function mineSweep(change: Partial<UnsweptBalanceEntity> = {}): Promise<void> {
        await changeBalance({ operatorTxId: null, minedTxId: await signSweep(), ...change });
      }

      it('is pending once we signed a sweep of it', async () => {
        await signSweep();

        expect(await reload()).toMatchObject({ settlementStatus: 'pending' });
      });

      it('is pending from the moment our sweep was mined until it is final', async () => {
        await mineSweep();
        expect(await reload()).toMatchObject({ settlementStatus: 'pending' });

        await sweep();
        expect(await reload()).toMatchObject({ settlementStatus: 'forwarded' });
      });

      it('is pending, not failed, once a sweep was mined after three tries that failed', async () => {
        await mineSweep({ attempts: 3 });

        expect(await reload()).toMatchObject({ settlementStatus: 'pending', exceptions: [] });
      });

      it('is pending no more when the final sweep left money behind', async () => {
        await arrive({ blockNumber: '1001' });
        await mineSweep();

        await sweep({ blockNumber: '1002' });

        expect(await reload()).toMatchObject({ settlementStatus: 'none' });
      });

      it('is forwarded once the sweep is final, although our transaction is not settled', async () => {
        await signSweep();
        await sweep();

        expect(await reload()).toMatchObject({ settlementStatus: 'forwarded' });
      });

      it('is pending when a sweep of somebody else is not final yet', async () => {
        await sweep({ status: 'detected' });

        expect(await reload()).toMatchObject({ settlementStatus: 'pending' });
      });

      it('is not pending when the destination has just refused it', async () => {
        await refuse({ status: 'detected' });

        expect(await reload()).toMatchObject({ settlementStatus: 'none' });
      });

      it.each([
        ['is not pending after a sweep failed', 2, []],
        ['shows when three in a row failed', 3, ['forward_failed']],
      ])('%s', async (_, attempts, exceptions) => {
        await changeBalance({ attempts, lastError: 'reverted' });

        expect(await reload()).toMatchObject({ settlementStatus: 'none', exceptions });
      });
    });
  });

  describe('the events it stores', () => {
    it('tells about each arrival with the payment as it is then', async () => {
      await arrive({ amount: '40' });
      await arrive({ amount: '60' });

      const events = await listEvents();
      expect(events.map(({ type }) => type)).toEqual([
        'payment.seen',
        'payment.partial',
        'payment.confirmed',
      ]);
      expect(events.map(({ data }) => data)).toMatchObject([
        { payment: { sequence: 1, status: 'partial' }, transfer: { amount: '40' } },
        { payment: { sequence: 1, received: { confirmed: '40' } }, transfer: { amount: '40' } },
        { payment: { sequence: 2, status: 'paid' }, transfer: { amount: '60' } },
      ]);
    });

    it.each([true, false])('are live like their payment: %s', async (livemode) => {
      payment = await insertPayment(dataSource, { livemode });
      await arrive();

      expect((await listEvents()).map((event) => event.livemode)).toEqual([livemode, livemode]);
    });

    it('tells what a sweep paid out', async () => {
      await arrive();
      await sweep();

      expect((await listEvents()).at(-1)).toMatchObject({
        type: 'payment.forwarded',
        data: {
          payment: { settlement_status: 'forwarded' },
          settlement: { merchant_amount: '99', fee_amount: '1' },
        },
      });
    });

    it('tells about two arrivals in one block that they were seen only once', async () => {
      await recordTransfers(
        dataSource,
        payment,
        arrivalAt(payment, { amount: '40' }),
        arrivalAt(payment, { amount: '60' }),
      );

      expect(await listEventTypes()).toEqual([
        'payment.seen',
        'payment.partial',
        'payment.confirmed',
      ]);
    });

    it('confirms every arrival at an address that takes any amount', async () => {
      payment = await insertPayment(dataSource, { kind: 'per_customer', amount: null });
      await arrive({ amount: '40' });
      await arrive({ amount: '40' });

      expect(await listEventTypes()).toEqual([
        'payment.seen',
        'payment.confirmed',
        'payment.seen',
        'payment.confirmed',
      ]);
      expect(await reload()).toMatchObject({ status: 'arrivals', paidAt: null });
    });

    it('stores one for checkout pages when a change has no event of its own', async () => {
      await arrive({ amount: '1', status: 'detected' });
      await settle('confirmed');

      const [, internal] = await listEvents();
      expect(internal).toMatchObject({ type: 'payment.state_changed', digest: payment.digest });
      expect(internal?.data).toEqual({});
    });

    it('wakes the relay, but only when something changed', async () => {
      const applyAgain = () =>
        dataSource.transaction((manager) => applyTransitions(manager, [payment.digest]));

      expect(await countWakeUps(() => arrive())).toBe(1);
      expect(await countWakeUps(applyAgain)).toBe(0);
    });
  });

  it('counts every visible change with a new version, and nothing else', async () => {
    const versions: number[] = [];
    const note = async (): Promise<void> => {
      versions.push((await reload()).stateVersion);
    };
    await arrive({ status: 'detected', amount: '1' });
    await note();
    await arrive({ status: 'detected', amount: '1', asset: ETH, match: 'wrong_asset' });
    await note();
    await dataSource.transaction((manager) => applyTransitions(manager, [payment.digest]));
    await note();

    expect(versions).toEqual([1, 2, 2]);
  });

  it('leaves nothing behind when the transaction fails', async () => {
    await expect(
      dataSource.transaction(async (manager) => {
        const saved = await manager.save(
          manager.create(TransferEntity, arrivalAt(payment)),
        );
        await applyTransitions(manager, [payment.digest], [saved]);
        throw new Error('crash before the commit');
      }),
    ).rejects.toThrow('crash before the commit');

    expect(await listEvents()).toEqual([]);
    expect(await reload()).toMatchObject({ status: 'waiting', receivedConfirmed: '0' });
  });

  it('counts transfers that are recorded at the same time', async () => {
    await Promise.all(Array.from({ length: 8 }, () => arrive({ amount: '20' })));

    expect(await reload()).toMatchObject({ receivedConfirmed: '160', status: 'overpaid' });
    const types = await listEventTypes();
    expect(types.filter((type) => type === 'payment.confirmed')).toHaveLength(1);
    expect(types.filter((type) => type === 'payment.overpaid')).toHaveLength(1);
  });

  describe('a payment with thousands of arrivals, when Postgres expects nine of each', () => {
    const arriveOften = (target: PaymentEntity, times: number): Promise<void> =>
      recordTransfers(
        dataSource,
        target,
        ...Array.from({ length: times }, () => arrivalAt(target, { amount: '1' })),
      );

    const readForOneMore = (target: PaymentEntity): Promise<number> =>
      dataSource.transaction(async (manager) => {
        const saved = await manager.save(manager.create(TransferEntity, arrivalAt(target)));
        return countReadRows(manager, () => applyTransitions(manager, [target.digest], [saved]));
      });

    it.each([
      ['the next one', '100', 'overpaid'],
      ['the one that completes it', '5100', 'paid'],
    ])('reads no more for %s than any other payment', async (_, amount, status) => {
      payment = await insertPayment(dataSource, { amount });
      const usual = await insertPayment(dataSource);
      for (const other of [usual, ...(await insertPayments(100))]) await arriveOften(other, 9);
      await dataSource.query('ANALYZE transfers');
      await arriveOften(payment, 5_000);

      expect(await readForOneMore(payment)).toBeLessThan((await readForOneMore(usual)) + 100);
      expect(await reload()).toMatchObject({ receivedConfirmed: '5100', status });
    });
  });

  describe('several payments of one block', () => {
    const recordBlock = (payments: readonly PaymentEntity[]): Promise<number> =>
      dataSource.transaction(async (manager) => {
        const arrivals = payments.map((target) => arrivalAt(target));
        const saved = await manager.save(manager.create(TransferEntity, arrivals));
        const query = vi.spyOn(manager.queryRunner ?? expect.fail('no transaction'), 'query');
        await applyTransitions(
          manager,
          payments.map(({ digest }) => digest),
          saved,
        );
        return query.mock.calls.length;
      });

    it('each get their own events', async () => {
      const payments = await insertPayments(3);
      await recordBlock(payments);

      for (const target of payments) {
        const digest = target.digest.toString('hex');
        expect(await reload(target)).toMatchObject({ status: 'paid', stateVersion: 1 });
        expect(await listEvents(target)).toMatchObject([
          { type: 'payment.seen', data: { payment: { digest } } },
          { type: 'payment.confirmed', data: { payment: { digest } } },
        ]);
      }
    });

    it('take as many queries as one', async () => {
      expect(await recordBlock(await insertPayments(50))).toBe(await recordBlock([payment]));
    });

    it('are locked in one order whatever plan Postgres picks, so no two blocks deadlock', async () => {
      const digests = (await insertPayments(8)).map(({ digest }) => digest);

      const locked = await dataSource.transaction(async (manager) => {
        await manager.query('SET LOCAL enable_indexscan = off');
        await manager.query('SET LOCAL enable_bitmapscan = off');
        return lockPayments(manager, digests);
      });

      expect(locked.map(({ digest }) => digest)).toEqual(digests.toSorted((a, b) => a.compare(b)));
    });
  });

  it('lets others point at a payment it has locked', async () => {
    await dataSource.transaction(async (manager) => {
      await applyTransitions(manager, [payment.digest]);
      await dataSource.getRepository(TransferEntity).insert(arrivalAt(payment));
    });
  });
});
