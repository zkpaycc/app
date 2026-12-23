import 'reflect-metadata';
import pg from 'pg';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { ALL_V2_ENTITIES } from './entities/index.js';
import { IdleCheckedPool } from './idle-checked-pool.js';
import { ALL_V2_MIGRATIONS, LATEST_MIGRATION_NAME } from './migrations/index.js';

export interface CreateDataSourceOptions {
  readonly logging?: boolean;
  readonly poolMax?: number;
}

/**
 * Creates the canonical TypeORM 1.1 Postgres 18 `DataSource` (`API-01`, `API-02`).
 * - `synchronize` is ALWAYS `false`.
 * - `migrationsRun` is ALWAYS `false` (migrations run via `node dist/main.js migrate` before deploy).
 * - `uuidExtension: 'pgcrypto'` matches `gen_random_uuid()`.
 * - Default pool max is `12` per instance so small HA Cloud SQL tiers stay comfortably under limits.
 */
export function createAppDataSource(
  databaseUrl: string,
  options: CreateDataSourceOptions = {},
): DataSource {
  const dsOptions: DataSourceOptions = {
    type: 'postgres',
    driver: { ...pg, Pool: IdleCheckedPool },
    url: databaseUrl,
    entities: [...ALL_V2_ENTITIES],
    migrations: [...ALL_V2_MIGRATIONS],
    migrationsTableName: 'migrations',
    migrationsRun: false,
    synchronize: false,
    uuidExtension: 'pgcrypto',
    logging: options.logging ?? false,
    extra: {
      max: options.poolMax ?? 12,
    },
  };
  return new DataSource(dsOptions);
}

/**
 * Checks whether Postgres is reachable AND the migration required by this image (`>=` semantics)
 * has been applied (`09-operations.md` "Readiness and rollback").
 * Checking existence of `LATEST_MIGRATION_NAME` rather than strict equality on the newest row ensures
 * rolling back an image after a newer expand-only migration ran still passes `/readyz`.
 */
export async function checkDatabaseReadiness(
  dataSource: DataSource,
): Promise<{ readonly ok: boolean; readonly reason?: string; readonly latestMigration?: string }> {
  if (!dataSource.isInitialized) {
    return { ok: false, reason: 'datasource_not_initialized' };
  }
  try {
    const applied: Array<{ name?: string }> = await dataSource.query(
      `SELECT name FROM migrations WHERE name = $1 LIMIT 1`,
      [LATEST_MIGRATION_NAME],
    );
    if (applied.length === 0) {
      const newest = (await dataSource
        .query(`SELECT name FROM migrations ORDER BY id DESC LIMIT 1`)
        .catch(() => [])) as Array<{ name?: string }>;
      const actual = newest[0]?.name;
      return {
        ok: false,
        reason: `migrations_behind:expected=${LATEST_MIGRATION_NAME},actual=${actual ?? 'none'}`,
        ...(actual !== undefined ? { latestMigration: actual } : {}),
      };
    }
    const newest: Array<{ name?: string }> = await dataSource.query(
      `SELECT name FROM migrations ORDER BY id DESC LIMIT 1`,
    );
    return {
      ok: true,
      latestMigration: newest[0]?.name ?? LATEST_MIGRATION_NAME,
    };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : 'db_query_failed',
    };
  }
}

export default createAppDataSource(
  process.env['DATABASE_URL'] ?? 'postgres://zkpay:zkpay@localhost:5432/zkpay',
);
