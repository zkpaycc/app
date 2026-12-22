import { createLogger, isProcessRole, PROCESS_ROLES } from '@app/domain';

interface Stoppable {
  shutdown(): Promise<void>;
}

const VALID_HEARTBEAT_ROLES = new Set(['monitor', 'sweeper', 'relay'] as const);
type HeartbeatRole = 'monitor' | 'sweeper' | 'relay';

function parseArgFlag(argv: readonly string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === name) {
      return argv[i + 1];
    }
    if (arg !== undefined && arg.startsWith(`${name}=`)) {
      return arg.slice(name.length + 1);
    }
  }
  return undefined;
}

async function runMigrationsAndExit(): Promise<void> {
  const logger = createLogger('migrate');
  const databaseUrl = process.env['DATABASE_URL'];
  if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
    logger.error('migrate_config_error', { reason: 'DATABASE_URL is required for migrate role.' });
    process.exit(1);
  }
  const { createAppDataSource } = await import('@app/db');
  const ds = createAppDataSource(databaseUrl, { poolMax: 2 });
  await ds.initialize();
  try {
    const applied = await ds.runMigrations({ transaction: 'each' });
    logger.info('migrations_applied', {
      count: applied.length,
      names: applied.map((m) => m.name),
    });
  } finally {
    await ds.destroy();
  }
  process.exit(0);
}

async function runCheckReadinessAndExit(extraArgs: readonly string[]): Promise<void> {
  const logger = createLogger('check-readiness');
  const redisUrl = process.env['REDIS_URL'];
  if (redisUrl === undefined || redisUrl.trim().length === 0) {
    logger.error('check_readiness_config_error', {
      reason: 'REDIS_URL is required for check-readiness role.',
    });
    process.exit(1);
  }

  const expectedTag =
    parseArgFlag(extraArgs, '--expected-tag') ?? process.env['IMAGE_DIGEST'] ?? 'dev-local';
  const rawRoles =
    parseArgFlag(extraArgs, '--roles') ??
    process.env['CHECK_READINESS_ROLES'] ??
    'monitor,sweeper,relay';
  const roles = rawRoles
    .split(',')
    .map((r) => r.trim())
    .filter((r): r is HeartbeatRole => VALID_HEARTBEAT_ROLES.has(r as HeartbeatRole));
  if (roles.length === 0) {
    logger.error('check_readiness_config_error', {
      reason: `No valid worker roles in "${rawRoles}". Expected subset of: monitor, sweeper, relay.`,
    });
    process.exit(1);
  }

  const timeoutMs = Number.parseInt(
    parseArgFlag(extraArgs, '--timeout-ms') ??
      process.env['CHECK_READINESS_TIMEOUT_MS'] ??
      '300000',
    10,
  );
  const pollIntervalMs = Number.parseInt(
    parseArgFlag(extraArgs, '--poll-ms') ?? process.env['CHECK_READINESS_POLL_MS'] ?? '3000',
    10,
  );
  const caCertPem = process.env['REDIS_TLS_CA_CERT'];

  const { createRedisClient, waitForWorkerHeartbeats } = await import('@app/db');
  const redis = createRedisClient(redisUrl, {
    ...(caCertPem !== undefined && caCertPem.trim().length > 0 ? { caCertPem } : {}),
  });

  try {
    logger.info('check_readiness_start', {
      expected_tag: expectedTag,
      roles,
      timeout_ms: timeoutMs,
    });
    const result = await waitForWorkerHeartbeats(redis, {
      roles,
      expectedImageTag: expectedTag,
      timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 300_000,
      pollIntervalMs: Number.isFinite(pollIntervalMs) && pollIntervalMs > 0 ? pollIntervalMs : 3_000,
    });
    if (!result.ok) {
      logger.error('check_readiness_failed', {
        expected_tag: expectedTag,
        ready_roles: result.readyRoles,
        missing_roles: result.missingRoles,
      });
      process.exit(1);
    }
    logger.info('check_readiness_passed', {
      expected_tag: expectedTag,
      ready_roles: result.readyRoles,
    });
  } finally {
    await redis.quit().catch(() => {});
  }
  process.exit(0);
}

async function boot(): Promise<void> {
  const role = process.argv[2];
  if (!isProcessRole(role)) {
    const logger = createLogger('boot');
    logger.error('invalid_process_role', {
      role: role ?? '',
      expected: PROCESS_ROLES,
    });
    process.exit(1);
  }

  if (role === 'migrate') {
    await runMigrationsAndExit();
    return;
  }

  if (role === 'check-readiness') {
    await runCheckReadinessAndExit(process.argv.slice(3));
    return;
  }

  const logger = createLogger(role);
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
    logger.info('process_signal_received', { signal, role });
    running
      .shutdown()
      .then(() => {
        process.exit(0);
      })
      .catch((err: unknown) => {
        logger.error('process_shutdown_error', { role, error: err });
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
  const logger = createLogger('boot');
  logger.error('fatal_boot_error', { error: err });
  process.exit(1);
});
