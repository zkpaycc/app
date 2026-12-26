import { parseDatabaseConfig } from '@app/domain';
import { createAppDataSource } from './data-source.js';
import { DATABASE_LIMITS } from './database-limits.js';
import { assertLocalDatabase } from './local-database.js';

export async function revertLastMigration(databaseUrl: string): Promise<void> {
  assertLocalDatabase(databaseUrl);

  const dataSource = createAppDataSource(databaseUrl, DATABASE_LIMITS.migrate);
  await dataSource.initialize();
  try {
    await dataSource.undoLastMigration({ transaction: 'each' });
  } finally {
    await dataSource.destroy();
  }
}

if (import.meta.main) await revertLastMigration(parseDatabaseConfig(process.env).DATABASE_URL);
