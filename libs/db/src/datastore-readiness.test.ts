import type { StructuredLogger } from '@app/domain';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openEmptyDatabase } from '../../../test/payments.js';
import { ALL_V2_MIGRATIONS, checkDatastores, createAppDataSource, createRedisClient } from './index.js';

const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const NOBODY = '127.0.0.1:1';

describe('checkDatastores', () => {
  let dataSource: DataSource;
  let redis: Redis;
  const error = vi.fn();
  const logger = { error } as unknown as StructuredLogger;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
    redis = createRedisClient(REDIS_URL);
  });

  beforeEach(() => {
    error.mockReset();
  });

  afterAll(async () => {
    redis.disconnect();
    await dataSource.destroy();
  });

  it('is ready when both answer', async () => {
    expect(await checkDatastores({ dataSource, redis, logger })).toEqual({
      ok: true,
      checks: { postgres: { ok: true }, redis: { ok: true } },
    });
    expect(error).not.toHaveBeenCalled();
  });

  it('names Postgres when it cannot be reached, and why only in the log', async () => {
    const unreachable = createAppDataSource(`postgresql://zkpay@${NOBODY}/zkpay`);
    await unreachable.initialize().catch(() => {});

    expect(await checkDatastores({ dataSource: unreachable, redis, logger })).toEqual({
      ok: false,
      checks: { postgres: { ok: false }, redis: { ok: true } },
    });
    expect(error).toHaveBeenCalledExactlyOnceWith('datastore_not_ready', {
      datastore: 'postgres',
      error: expect.any(Error) as Error,
    });
  });

  it('names Redis when it cannot be reached, and why only in the log', async () => {
    const unreachable = createRedisClient(`redis://${NOBODY}`);
    unreachable.on('error', () => {});

    expect(await checkDatastores({ dataSource, redis: unreachable, logger })).toEqual({
      ok: false,
      checks: { postgres: { ok: true }, redis: { ok: false } },
    });
    expect(error).toHaveBeenCalledExactlyOnceWith('datastore_not_ready', {
      datastore: 'redis',
      error: expect.any(Error) as Error,
    });
    unreachable.disconnect();
  });

  it('is not ready while the newest migration is missing', async () => {
    for (const _ of ALL_V2_MIGRATIONS) await dataSource.undoLastMigration();

    expect(await checkDatastores({ dataSource, redis, logger })).toMatchObject({
      ok: false,
      checks: { postgres: { ok: false } },
    });

    await dataSource.runMigrations();
    expect(await checkDatastores({ dataSource, redis, logger })).toMatchObject({ ok: true });
  });

  it('is ready when the database is ahead, so that an image can be rolled back', async () => {
    await dataSource.query(`INSERT INTO migrations ("timestamp", name) VALUES (9, 'Later9')`);

    expect(await checkDatastores({ dataSource, redis, logger })).toMatchObject({ ok: true });
  });
});
