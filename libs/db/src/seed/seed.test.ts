import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openEmptyDatabase } from '../../../../test/payments.js';
import { seedFormatVectors } from './seed.js';

const LOCAL = 'postgresql://zkpay@localhost/zkpay';

describe('seedFormatVectors', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  it('adds a payment for each family, once', async () => {
    expect(await seedFormatVectors(dataSource, LOCAL)).toEqual({ inserted: 6, total: 6 });
    expect(await seedFormatVectors(dataSource, LOCAL)).toEqual({ inserted: 0, total: 6 });
  });

  it('refuses a database on another machine', async () => {
    const remote = 'postgresql://zkpay@prod.db.example.com/zkpay';

    await expect(seedFormatVectors(dataSource, remote)).rejects.toThrow('non-local host');
  });
});
