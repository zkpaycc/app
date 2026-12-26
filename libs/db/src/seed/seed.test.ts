import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_URL, openEmptyDatabase } from '../../../../test/stores.js';
import { seedFormatVectors } from './seed.js';

describe('seedFormatVectors', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  it('adds a payment for each family, once', async () => {
    expect(await seedFormatVectors(DATABASE_URL)).toEqual({ inserted: 6, total: 6 });
    expect(await seedFormatVectors(DATABASE_URL)).toEqual({ inserted: 0, total: 6 });
  });

  it('refuses a database that others may use', async () => {
    const shared = 'postgresql://zkpay@prod.db.example.com/zkpay';

    await expect(seedFormatVectors(shared)).rejects.toThrow('not for prod.db.example.com');
  });
});
