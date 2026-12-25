import type { StructuredLogger } from '@app/domain';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { LATEST_MIGRATION_NAME } from './migrations/index.js';

export interface Datastores {
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly logger: StructuredLogger;
}

export interface DatastoreReadiness {
  readonly ok: boolean;
  readonly checks: Readonly<Record<'postgres' | 'redis', { readonly ok: boolean }>>;
}

/** What went wrong is only logged, because anyone may read whether the API is ready. */
export async function checkDatastores({
  dataSource,
  redis,
  logger,
}: Datastores): Promise<DatastoreReadiness> {
  const check = async (datastore: string, ask: Promise<unknown>): Promise<{ ok: boolean }> => {
    try {
      await ask;
      return { ok: true };
    } catch (error) {
      logger.error('datastore_not_ready', { datastore, error });
      return { ok: false };
    }
  };
  const [postgres, valkey] = await Promise.all([
    check('postgres', assertMigrated(dataSource)),
    check('redis', redis.ping()),
  ]);
  return { ok: postgres.ok && valkey.ok, checks: { postgres, redis: valkey } };
}

/** Later migrations are fine, so that an image can be rolled back after they ran. */
async function assertMigrated(dataSource: DataSource): Promise<void> {
  const applied = await dataSource.query<{ name: string }[]>(
    'SELECT name FROM migrations ORDER BY id DESC',
  );
  if (applied.some(({ name }) => name === LATEST_MIGRATION_NAME)) return;
  throw new Error(
    `The database is at migration ${applied[0]?.name ?? 'none'}, but needs ${LATEST_MIGRATION_NAME}`,
  );
}
