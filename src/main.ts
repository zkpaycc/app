import { isProcessRole, PROCESS_ROLES } from '@app/domain';

interface Stoppable {
  shutdown(): Promise<void>;
}

async function runMigrationsAndExit(): Promise<void> {
  const databaseUrl = process.env['DATABASE_URL'];
  if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
    process.stderr.write('DATABASE_URL is required for migrate role.\n');
    process.exit(1);
  }
  const { createAppDataSource } = await import('@app/db');
  const ds = createAppDataSource(databaseUrl, { poolMax: 2 });
  await ds.initialize();
  try {
    const applied = await ds.runMigrations({ transaction: 'each' });
    process.stdout.write(
      `Applied ${String(applied.length)} migration(s): ${applied.map((m) => m.name).join(', ') || '(up to date)'}\n`,
    );
  } finally {
    await ds.destroy();
  }
  process.exit(0);
}

async function boot(): Promise<void> {
  const role = process.argv[2];
  if (!isProcessRole(role)) {
    process.stderr.write(
      `Invalid or missing process role "${role ?? ''}". Expected one of: ${PROCESS_ROLES.join(', ')}\n`,
    );
    process.exit(1);
  }

  if (role === 'migrate') {
    await runMigrationsAndExit();
    return;
  }

  let running: Stoppable;
  if (role === 'api') {
    const { startApiProcess } = await import('@app/api');
    running = await startApiProcess(process.env);
  } else if (role === 'monitor') {
    const { startMonitorProcess } = await import('@app/monitor');
    running = await startMonitorProcess(process.env);
  } else if (role === 'sweeper') {
    const { startSweeperProcess } = await import('@app/sweeper');
    running = await startSweeperProcess(process.env);
  } else {
    const { startRelayProcess } = await import('@app/relay');
    running = await startRelayProcess(process.env);
  }

  let stopping = false;
  const handleSignal = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    process.stdout.write(`Received ${signal}, shutting down ${role}...\n`);
    running
      .shutdown()
      .then(() => {
        process.exit(0);
      })
      .catch((err: unknown) => {
        process.stderr.write(
          `Shutdown error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.exit(1);
      });
  };

  process.once('SIGTERM', () => {
    handleSignal('SIGTERM');
  });
  process.once('SIGINT', () => {
    handleSignal('SIGINT');
  });
}

boot().catch((err: unknown) => {
  process.stderr.write(
    `Fatal boot error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
