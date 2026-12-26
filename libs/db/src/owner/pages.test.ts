import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ETH, insertPayment, recordTransfers, sweepOf } from '../../../../test/payments.js';
import { countReadRows } from '../../../../test/read-rows.js';
import { openEmptyDatabase } from '../../../../test/stores.js';
import { MerchantEntity } from '../entities/index.js';
import {
  createOwnerScope,
  listOwnerForwards,
  listOwnerPayments,
  type OwnerScope,
  type PaymentFilter,
} from './index.js';

describe('a page of a list', () => {
  let dataSource: DataSource;
  let merchantId: string;
  let scope: OwnerScope;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    ({ id: merchantId } = await dataSource.getRepository(MerchantEntity).save({}));
    scope = createOwnerScope({ merchantId, role: 'owner', via: 'session' });
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  it('has the newest rows, whichever way Postgres reads the table', async () => {
    const insertOn = (day: number) =>
      insertPayment(dataSource, { merchantId, createdAt: new Date(Date.UTC(2026, 0, day)) });
    for (const day of [1, 2, 3, 4]) await insertOn(day);
    const newest = await insertOn(5);

    const { rows } = await dataSource.transaction(async (manager) => {
      await manager.query('SET LOCAL enable_indexscan = off');
      await manager.query('SET LOCAL enable_indexonlyscan = off');
      await manager.query('SET LOCAL enable_bitmapscan = off');
      return listOwnerPayments(manager, scope, {}, { limit: 1 });
    });

    expect(rows.map(({ digest }) => digest)).toEqual([newest.digest]);
  });

  it.each<[string, PaymentFilter]>([
    ['status', { status: 'held' }],
    ['kind', { kind: 'reusable' }],
    ['network', { network: 'eip155:1' }],
    ['asset', { assets: [ETH] }],
  ])('sees in the index that no open decision has the %s', async (_, filter) => {
    for (let i = 0; i < 30; i += 1) {
      await insertPayment(dataSource, { merchantId, exceptions: ['late'] });
    }

    const readRows = await dataSource.transaction(async (manager) => {
      await manager.query('SET LOCAL enable_seqscan = off');
      return countReadRows(manager, () =>
        listOwnerPayments(manager, scope, { ...filter, exception: 'late' }, { limit: 25 }),
      );
    });

    expect(readRows).toBeLessThan(10);
  });

  it('reads no more of a long list of forwards than it shows', async () => {
    const payment = await insertPayment(dataSource, { merchantId });
    const sweeps = Array.from({ length: 300 }, (_, minute) =>
      sweepOf(payment, { blockTime: new Date(Date.UTC(2026, 0, 1, 0, minute)) }),
    );
    await recordTransfers(dataSource, payment, ...sweeps);

    const readRows = await dataSource.transaction(async (manager) => {
      await manager.query('ANALYZE transfers');
      await manager.query('SET LOCAL enable_seqscan = off');
      return countReadRows(manager, () => listOwnerForwards(manager, scope, {}, { limit: 5 }));
    });

    expect(readRows).toBeLessThan(50);
  });
});
