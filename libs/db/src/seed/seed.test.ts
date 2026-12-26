import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openEmptyDatabase } from '../../../../test/stores.js';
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
    const seed = () => seedFormatVectors(dataSource, 'postgresql://zkpay@localhost/zkpay');

    expect(await seed()).toEqual({ inserted: 6, total: 6 });
    expect(await seed()).toEqual({ inserted: 0, total: 6 });
  });

  it.each(['127.0.0.1', '[::1]', 'postgres'])('takes a database at %s', async (host) => {
    const seeding = seedFormatVectors(dataSource, `postgresql://zkpay@${host}/zkpay`);

    await expect(seeding).resolves.toMatchObject({ total: 6 });
  });

  it('does not repeat an address that it cannot read, because it holds a password', async () => {
    const seeding = seedFormatVectors(dataSource, 'postgresql://zkpay:hunter2@[localhost/zkpay');

    await expect(seeding).rejects.toThrow(/^DATABASE_URL is not a URL$/);
  });

  it('refuses a database on another machine', async () => {
    const remote = 'postgresql://zkpay@prod.db.example.com/zkpay';

    await expect(seedFormatVectors(dataSource, remote)).rejects.toThrow('not for prod.db.example.com');
  });
});
