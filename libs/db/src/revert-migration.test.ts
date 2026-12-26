import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_URL, openEmptyDatabase } from '../../../test/stores.js';
import { revertLastMigration } from './revert-migration.js';

describe('revertLastMigration', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  it('takes back what the last migration did', async () => {
    await revertLastMigration(DATABASE_URL);

    expect(await dataSource.query(`SELECT to_regclass('payments') AS payments`)).toEqual([
      { payments: null },
    ]);
  });

  it('refuses a database that others may use', async () => {
    const shared = 'postgresql://zkpay@prod.db.example.com/zkpay';

    await expect(revertLastMigration(shared)).rejects.toThrow('not for prod.db.example.com');
  });
});
