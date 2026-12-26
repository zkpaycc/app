import { DATABASE_LIMITS, createAppDataSource, waitForDatabase } from '@app/db';
import { createLogger, parseDatabaseConfig } from '@app/domain';

export async function runMigrations(
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const { DATABASE_URL } = parseDatabaseConfig(env);
  const logger = createLogger('migrate');
  await waitForDatabase(DATABASE_URL, logger);
  const dataSource = createAppDataSource(DATABASE_URL, DATABASE_LIMITS.migrate);
  await dataSource.initialize();
  try {
    const applied = await dataSource.runMigrations({ transaction: 'each' });
    logger.info('migrations_applied', {
      count: applied.length,
      names: applied.map((migration) => migration.name),
    });
  } finally {
    await dataSource.destroy();
  }
}
