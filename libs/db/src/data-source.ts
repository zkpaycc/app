import 'reflect-metadata';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { ALL_V2_ENTITIES } from './entities/index.js';
import { ALL_V2_MIGRATIONS, LATEST_MIGRATION_NAME } from './migrations/index.js';

export interface CreateDataSourceOptions {
  readonly logging?: boolean;
  readonly poolMax?: number;
}

/**
 * Creates the canonical TypeORM 1.1 Postgres 18 `DataSource` (`API-01`, `API-02`).
 * - `synchronize` is ALWAYS `false`.
 * - `migrationsRun` is ALWAYS `false` (migrations run via the dedicated migration job before deploy).
 * - `uuidExtension: 'pgcrypto'` matches `gen_random_uuid()`.
 */
export function createAppDataSource(
  databaseUrl: string,
  options: CreateDataSourceOptions = {},
): DataSource {
  const dsOptions: DataSourceOptions = {
    type: 'postgres',
    url: databaseUrl,
    entities: [...ALL_V2_ENTITIES],
    migrations: [...ALL_V2_MIGRATIONS],
    migrationsTableName: 'migrations',
    migrationsRun: false,
    synchronize: false,
    uuidExtension: 'pgcrypto',
    logging: options.logging ?? false,
    extra: {
      max: options.poolMax ?? 20,
    },
  };
  return new DataSource(dsOptions);
}

/**
 * Checks whether Postgres is reachable AND the latest migration bundled in this image is recorded
 * as the newest row in TypeORM's `migrations` table (`API-01` `/readyz` contract).
 */
export async function checkDatabaseReadiness(
  dataSource: DataSource,
): Promise<{ readonly ok: boolean; readonly reason?: string; readonly latestMigration?: string }> {
  if (!dataSource.isInitialized) {
    return { ok: false, reason: 'datasource_not_initialized' };
  }
  try {
    const rows: Array<{ name?: string }> = await dataSource.query(
      `SELECT name FROM migrations ORDER BY id DESC LIMIT 1`,
    );
    const latest = rows[0]?.name;
    if (latest !== LATEST_MIGRATION_NAME) {
      return {
        ok: false,
        reason: `migrations_behind:expected=${LATEST_MIGRATION_NAME},actual=${latest ?? 'none'}`,
        ...(latest !== undefined ? { latestMigration: latest } : {}),
      };
    }
    return { ok: true, latestMigration: latest };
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
