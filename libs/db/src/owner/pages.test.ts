import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertPayment } from '../../../../test/payments.js';
import { openEmptyDatabase } from '../../../../test/stores.js';
import { MerchantEntity } from '../entities/index.js';
import { createOwnerScope, listOwnerPayments } from './index.js';

describe('a page of a list', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  it('has the newest rows, whichever way Postgres reads the table', async () => {
    const { id: merchantId } = await dataSource.getRepository(MerchantEntity).save({});
    const scope = createOwnerScope({ merchantId, role: 'owner', via: 'session' });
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
});
