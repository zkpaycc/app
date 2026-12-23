import { createAppDataSource } from '@app/db';
import { createLogger } from '@app/domain';

export async function runMigrations(
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const databaseUrl = env['DATABASE_URL']?.trim() ?? '';
  if (databaseUrl.length === 0) {
    throw new Error('DATABASE_URL is required for the migrate role.');
  }
  const dataSource = createAppDataSource(databaseUrl, { poolMax: 2 });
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
