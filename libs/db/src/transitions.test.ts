import { Client } from 'pg';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ETH,
  arrivalAt,
  insertPayment,
  openEmptyDatabase,
  recordTransfers,
  sweepOf,
} from '../../../test/payments.js';
import {
  EventEntity,
  OperatorTxEntity,
  PaymentEntity,
  TransferEntity,
  applyTransitions,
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

  const reload = (): Promise<PaymentEntity> =>
    dataSource.getRepository(PaymentEntity).findOneByOrFail({ digest: payment.digest });

  const listEvents = (): Promise<EventEntity[]> =>
    dataSource
      .getRepository(EventEntity)
      .find({ where: { digest: payment.digest }, order: { seq: 'ASC' } });

  const listEventTypes = async (): Promise<string[]> =>
    (await listEvents()).map(({ type }) => type);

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

    it('keeps the time of the first completion when more money arrives', async () => {
      await arrive();
      await arrive({ blockTime: AFTER_QUOTE_END });

      expect(await reload()).toMatchObject({ status: 'overpaid', paidAt: QUOTE_END });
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
      await sweep({ match: 'deferred', amount: '100', feeAmount: '0' });
      expect(await reload()).toMatchObject({ status: 'held', settlementStatus: 'held' });

      await sweep({ blockNumber: '1002' });

      expect(await reload()).toMatchObject({ status: 'paid', settlementStatus: 'forwarded' });
    });

    it('is pending while our own sweep is under way', async () => {
      await arrive();
      await dataSource.getRepository(OperatorTxEntity).insert({
        network: payment.network,
        signerAddress: '0x01',
        purpose: 'sweep',
        unsigned: Buffer.alloc(1),
        rawTx: Buffer.alloc(1),
        txHash: payment.depositAddress,
        status: 'broadcast',
        digests: [payment.digest],
      });

      await dataSource.transaction((manager) => applyTransitions(manager, [payment.digest]));

      expect(await reload()).toMatchObject({ settlementStatus: 'pending' });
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

    it('confirms every arrival at an address that takes any amount', async () => {
      payment = await insertPayment(dataSource, { kind: 'reusable', amount: null });
      await arrive({ amount: '40' });
      await arrive({ amount: '40' });

      expect(await listEventTypes()).toEqual([
        'payment.seen',
        'payment.confirmed',
        'payment.confirmed',
      ]);
      expect(await reload()).toMatchObject({ status: 'arrivals', paidAt: null });
    });

    it('stores one for checkout pages when a change has no event of its own', async () => {
      await arrive({ amount: '1', status: 'detected' });
      await settle('confirmed');

      expect(await listEventTypes()).toEqual(['payment.seen', 'payment.state_changed']);
    });

    it('wakes up those who listen, but only when something changed', async () => {
      const listener = new Client({ connectionString: process.env['DATABASE_URL'] });
      await listener.connect();
      const notified = vi.fn();
      listener.on('notification', notified);
      await listener.query('LISTEN zkpay_events');

      await arrive();
      await listener.query('SELECT 1');
      expect(notified).toHaveBeenCalledTimes(1);

      await dataSource.transaction((manager) => applyTransitions(manager, [payment.digest]));
      await listener.query('SELECT 1');
      expect(notified).toHaveBeenCalledTimes(1);
      await listener.end();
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

  it('reads as little after thousands of arrivals as after one', async () => {
    const rowsRead = (target: PaymentEntity): Promise<number> =>
      dataSource.transaction(async (manager) => {
        const saved = await manager.save(manager.create(TransferEntity, arrivalAt(target)));
        await applyTransitions(manager, [target.digest], [saved]);
        const [{ rows } = { rows: 0 }] = await manager.query<{ rows: number }[]>(
          'SELECT sum(seq_tup_read + idx_tup_fetch)::int AS rows FROM pg_stat_xact_user_tables',
        );
        return rows;
      });
    const quiet = await insertPayment(dataSource);
    await recordTransfers(dataSource, quiet, arrivalAt(quiet));
    await recordTransfers(
      dataSource,
      payment,
      ...Array.from({ length: 5_000 }, () => arrivalAt(payment, { amount: '1' })),
    );

    expect(await rowsRead(payment)).toBeLessThan((await rowsRead(quiet)) + 100);
    expect(await reload()).toMatchObject({ receivedConfirmed: '5100' });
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

    const insertPayments = (count: number): Promise<PaymentEntity[]> =>
      Promise.all(Array.from({ length: count }, () => insertPayment(dataSource)));

    it('each get their own events', async () => {
      const others = await insertPayments(2);
      await recordBlock([payment, ...others]);

      for (payment of [payment, ...others]) {
        const digest = payment.digest.toString('hex');
        expect(await reload()).toMatchObject({ status: 'paid', stateVersion: 1 });
        expect(await listEvents()).toMatchObject([
          { type: 'payment.seen', data: { payment: { digest } } },
          { type: 'payment.confirmed', data: { payment: { digest } } },
        ]);
      }
    });

    it('take as many queries as one', async () => {
      expect(await recordBlock(await insertPayments(50))).toBe(await recordBlock([payment]));
    });
  });

  it('tells about two arrivals in one block that they were seen only once', async () => {
    await recordTransfers(
      dataSource,
      payment,
      arrivalAt(payment, { amount: '40' }),
      arrivalAt(payment, { amount: '60' }),
    );

    expect(await listEventTypes()).toEqual(['payment.seen', 'payment.partial', 'payment.confirmed']);
  });

  it('lets others point at a payment it has locked', async () => {
    await dataSource.transaction(async (manager) => {
      await applyTransitions(manager, [payment.digest]);
      await dataSource.getRepository(TransferEntity).insert(arrivalAt(payment));
    });
  });
});
