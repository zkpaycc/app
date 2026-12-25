import 'reflect-metadata';
import { parseMigrateConfig } from '@app/domain';
import { createAppDataSource } from './data-source.js';
import { DATABASE_LIMITS } from './database-limits.js';

const { DATABASE_URL, NODE_ENV } = parseMigrateConfig();
if (NODE_ENV === 'production') {
  throw new Error('A migration of the production database is never taken back.');
}

const dataSource = createAppDataSource(DATABASE_URL, DATABASE_LIMITS.migrate);
await dataSource.initialize();
try {
  await dataSource.undoLastMigration({ transaction: 'each' });
} finally {
  await dataSource.destroy();
}
