import { PaymentEntity, createAppDataSource } from '@app/db';
import { createLogger } from '@app/domain';
import type { DataSource, EntityManager, QueryRunner } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WatchSetManager } from './store.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const NETWORK = 'eip155:10';

const addressOf = (id: number): string => `0x${id.toString(16).padStart(40, '0')}`;

const digestOf = (id: number): Buffer => Buffer.alloc(32, addressOf(id).slice(2), 'hex');

function paymentRow(id: number): Partial<PaymentEntity> {
  const bytes = Buffer.from(addressOf(id).slice(2), 'hex');
  return {
    digest: digestOf(id),
    idBytes: bytes,
    format: 2,
    family: 'eip155',
    scheme: 1,
    networkRef: Buffer.from([10]),
    network: NETWORK,
    anchor: bytes,
    destination: bytes,
    destinationCaip10: `${NETWORK}:${addressOf(id)}`,
    nonce: Buffer.alloc(16, bytes),
    terms: Buffer.alloc(0),
    asset: `${NETWORK}/slip44:60`,
    amount: '1',
    quoteExpiry: null,
    depositBytes: bytes,
    depositAddress: addressOf(id),
    watchAddress: addressOf(id),
    ref: id.toString(16).padStart(10, '0'),
    kind: 'single',
    livemode: true,
    merchantId: null,
    registeredVia: 'anonymous',
  };
}

describe('WatchSetManager sync', () => {
  let dataSource: DataSource;
  let watch: WatchSetManager;

  const save = (manager: EntityManager, ...ids: number[]): Promise<unknown> =>
    manager.getRepository(PaymentEntity).insert(ids.map(paymentRow));

  const watched = (...ids: number[]): boolean[] => ids.map((id) => watch.mayContain(addressOf(id)));

  beforeAll(async () => {
    dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations();
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE payments CASCADE');
    watch = new WatchSetManager({ dataSource, family: 'eip155', syncPageSize: 2, settleMarginMs: 0 });
  });

  afterEach(() => {
    watch.stopListening();
  });

  afterAll(() => dataSource.destroy());

  describe('a payment whose transaction ends after a newer one', () => {
    let late: QueryRunner;

    beforeEach(async () => {
      late = dataSource.createQueryRunner();
      await late.startTransaction();
      await save(late.manager, 1);
    });

    afterEach(async () => {
      if (late.isTransactionActive) await late.rollbackTransaction();
      await late.release();
    });

    it('is added when the newer one was synced first', async () => {
      await watch.reload();
      await save(dataSource.manager, 2);
      await watch.syncSinceLast();
      expect(watched(1, 2)).toEqual([false, true]);

      await late.commitTransaction();
      await watch.syncSinceLast();

      expect(watched(1, 2)).toEqual([true, true]);
    });

    it('is added when the newer one was already there at startup', async () => {
      await save(dataSource.manager, 2);
      await watch.reload();
      expect(watched(1, 2)).toEqual([false, true]);

      await late.commitTransaction();
      await watch.syncSinceLast();

      expect(watched(1, 2)).toEqual([true, true]);
    });
  });

  it('adds a payment whose notification was missed, although a newer one arrived', async () => {
    await watch.reload();
    await save(dataSource.manager, 1);
    await save(dataSource.manager, 2);

    await watch.addByDigest(digestOf(2).toString('hex'));
    await watch.syncSinceLast();

    expect(watched(1, 2)).toEqual([true, true]);
  });

  it('reads every page of payments that share a creation time', async () => {
    await watch.reload();
    await save(dataSource.manager, 1, 2, 3, 4, 5);

    await watch.syncSinceLast();

    expect(watched(1, 2, 3, 4, 5)).toEqual([true, true, true, true, true]);
  });

  it.each([
    ['at startup', () => watch.reload()],
    ['by a sync', () => watch.syncSinceLast()],
  ])('does not read again what was read %s', async (_name, read) => {
    await read();
    await dataSource
      .getRepository(PaymentEntity)
      .insert({ ...paymentRow(1), createdAt: new Date(Date.now() - 3_600_000) });

    await watch.syncSinceLast();

    expect(watched(1)).toEqual([false]);
  });

  it('does not grow when it reads the same payment again', async () => {
    watch = new WatchSetManager({ dataSource, family: 'eip155', initialBloomCapacity: 8 });
    await save(dataSource.manager, 1);
    await watch.reload();
    const size = watch.bloomByteLength;

    for (let i = 0; i < 1_500; i += 1) await watch.addByDigest(digestOf(1).toString('hex'));

    expect(watch.bloomByteLength).toBe(size);
  });

  it('adds only the payments on its own network', async () => {
    watch = new WatchSetManager({ dataSource, family: 'eip155', networkFilter: NETWORK });
    await watch.reload();
    await save(dataSource.manager, 1);
    await dataSource
      .getRepository(PaymentEntity)
      .insert({ ...paymentRow(2), network: 'eip155:8453' });

    await watch.syncSinceLast();

    expect(watched(1, 2)).toEqual([true, false]);
  });

  it('still finds a payment that turns up half a minute late from an unseen transaction', async () => {
    watch = new WatchSetManager({ dataSource, family: 'eip155' });
    await watch.reload();
    await dataSource
      .getRepository(PaymentEntity)
      .insert({ ...paymentRow(1), createdAt: new Date(Date.now() - 30_000) });

    await watch.syncSinceLast();

    expect(watched(1)).toEqual([true]);
  });

  describe('while listening', () => {
    let lines: string[];

    beforeEach(async () => {
      lines = [];
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      await watch.reload();
      await save(dataSource.manager, 1);
      const logger = createLogger('monitor', { sink: (line) => lines.push(line) });
      await watch.startListening(DATABASE_URL, logger);
      await untilWatched(1);
      await save(dataSource.manager, 2);
      expect(watched(2)).toEqual([false]);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function untilWatched(id: number): Promise<void> {
      const deadline = Date.now() + 10_000;
      while (!watch.mayContain(addressOf(id))) {
        if (Date.now() > deadline) throw new Error(`Payment ${String(id)} was not added`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    const announce = (id: number): Promise<unknown> =>
      dataSource.query(`SELECT pg_notify('zkpay_payments', $1)`, [digestOf(id).toString('hex')]);

    it('adds a payment as soon as it is announced', async () => {
      await announce(2);

      await untilWatched(2);
    });

    it('adds a payment that was not announced within a minute', async () => {
      vi.advanceTimersByTime(60_000);

      await untilWatched(2);
    });

    it.each([
      ['an announced payment', () => announce(2)],
      ['the payments of the last minute', () => vi.advanceTimersByTime(60_000)],
    ])('survives and logs a failure to read %s', async (_name, trigger) => {
      const query = dataSource.query.bind(dataSource);
      const failing = vi.spyOn(dataSource, 'query').mockImplementation((sql, ...rest) =>
        sql.includes('pg_notify')
          ? query(sql, ...rest)
          : Promise.reject(new Error('postgres restarting')),
      );

      await trigger();
      while (lines.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      failing.mockRestore();

      expect(lines.join('\n')).toContain('watch_set_sync_failed');
      await announce(2);
      await untilWatched(2);
    });

    it('catches up as soon as its connection is back', async () => {
      await dataSource.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE datname = current_database() AND query = 'LISTEN "zkpay_payments"'`,
      );

      await untilWatched(2);
    });
  });
});
