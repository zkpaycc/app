import 'reflect-metadata';
import { createAppDataSource } from './data-source.js';

async function main(): Promise<void> {
  const direction = process.argv[2] ?? 'up';
  const databaseUrl = process.env['DATABASE_URL'];
  if (databaseUrl === undefined || databaseUrl.length === 0) {
    process.stderr.write('Error: DATABASE_URL is required\n');
    process.exit(1);
  }

  if (direction === 'down' && process.env['NODE_ENV'] === 'production') {
    process.stderr.write('Error: migrate:revert is strictly forbidden when NODE_ENV=production\n');
    process.exit(1);
  }

  const ds = createAppDataSource(databaseUrl);
  await ds.initialize();
  try {
    if (direction === 'up') {
      const executed = await ds.runMigrations({ transaction: 'each' });
      process.stdout.write(
        `Applied ${String(executed.length)} migration(s): ${executed.map((m) => m.name).join(', ') || 'none'}\n`,
      );
    } else if (direction === 'down') {
      await ds.undoLastMigration({ transaction: 'each' });
      process.stdout.write('Reverted last migration\n');
    } else {
      process.stderr.write(`Unknown direction "${direction}". Expected "up" or "down".\n`);
      process.exit(1);
    }
  } finally {
    await ds.destroy();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
