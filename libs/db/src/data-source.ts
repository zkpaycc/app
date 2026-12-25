import 'reflect-metadata';
import pg, { type PoolConfig } from 'pg';
import { DataSource } from 'typeorm';
import { DATABASE_LIMITS, type DatabaseLimits } from './database-limits.js';
import { ALL_V2_ENTITIES } from './entities/index.js';
import { IdleCheckedPool } from './idle-checked-pool.js';
import { ALL_V2_MIGRATIONS } from './migrations/index.js';

const CONNECT_TIMEOUT_MS = 10_000;
const KEEP_ALIVE_IDLE_MS = 10_000;
const IDLE_TRANSACTION_TIMEOUT_MS = 60_000;
/** Lets Postgres stop a slow statement itself, which keeps the connection usable. */
const ANSWER_GRACE_MS = 1_000;
/**
 * For an SSD and one CPU. By default Postgres plans for a spinning disk and spare CPUs, and then
 * reads whole tables instead of their indexes.
 */
const PLANNER_OPTIONS = '-c random_page_cost=1.1 -c max_parallel_workers_per_gather=0';

export function createAppDataSource(
  databaseUrl: string,
  limits: DatabaseLimits = DATABASE_LIMITS.worker,
): DataSource {
  return new DataSource({
    type: 'postgres',
    driver: { ...pg, Pool: IdleCheckedPool },
    url: databaseUrl,
    entities: [...ALL_V2_ENTITIES],
    migrations: [...ALL_V2_MIGRATIONS],
    migrationsTableName: 'migrations',
    migrationsRun: false,
    synchronize: false,
    uuidExtension: 'pgcrypto',
    installExtensions: false,
    extra: poolConfigOf(limits),
  });
}

function poolConfigOf({
  connections,
  longestConnectMs = CONNECT_TIMEOUT_MS,
  longestQueryMs,
}: DatabaseLimits): PoolConfig {
  return {
    max: connections,
    connectionTimeoutMillis: longestConnectMs,
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEP_ALIVE_IDLE_MS,
    idle_in_transaction_session_timeout: IDLE_TRANSACTION_TIMEOUT_MS,
    options: PLANNER_OPTIONS,
    ...(longestQueryMs !== undefined && {
      statement_timeout: longestQueryMs,
      query_timeout: longestQueryMs + ANSWER_GRACE_MS,
    }),
  };
}
