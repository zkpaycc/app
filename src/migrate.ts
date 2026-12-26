import { DATABASE_LIMITS, createAppDataSource } from '@app/db';
import { createLogger, parseMigrateConfig } from '@app/domain';

export async function runMigrations(
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const { DATABASE_URL } = parseMigrateConfig(env);
  const dataSource = createAppDataSource(DATABASE_URL, DATABASE_LIMITS.migrate);
  await dataSource.initialize();
  try {
    const applied = await dataSource.runMigrations({ transaction: 'each' });
    createLogger('migrate').info('migrations_applied', {
      count: applied.length,
      names: applied.map((migration) => migration.name),
    });
  } finally {
    await dataSource.destroy();
  }
}
