import { waitForDatabase } from '@app/db';
import {
  createLogger,
  parseDatabaseConfig,
  parseProcessCommand,
  parseWorkerConfig,
  type ProcessCommand,
  type StructuredLogger,
  type WorkerRole,
} from '@app/domain';
import type { ProcessModule } from '@app/process-host';

interface Stoppable {
  shutdown(): Promise<void>;
}

type LongRunningCommand = Extract<ProcessCommand, { kind: 'api' | 'workers' }>;

async function loadModule(role: WorkerRole): Promise<ProcessModule> {
  switch (role) {
    case 'monitor': {
      const { MonitorModule } = await import('@app/monitor');
      return new MonitorModule(process.env);
    }
    case 'sweeper': {
      const { SweeperModule } = await import('@app/sweeper');
      return new SweeperModule(process.env);
    }
    case 'relay': {
      const { RelayModule } = await import('@app/relay');
      return new RelayModule(process.env);
    }
  }
}

async function startProcess(command: LongRunningCommand): Promise<Stoppable> {
  if (command.kind === 'api') {
    const { startApiProcess } = await import('@app/api');
    return startApiProcess(process.env);
  }
  const { startWorkerProcess } = await import('@app/process-host');
  const modules = await Promise.all(command.roles.map(loadModule));
  return startWorkerProcess(parseWorkerConfig(process.env), modules);
}

/** Listens before the start finishes, so a SIGTERM during boot still ends in a clean shutdown. */
function exitOnSignal(logger: StructuredLogger, started: Promise<Stoppable>): void {
  let stopping = false;
  const stop = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.info('process_signal_received', { signal });
    try {
      await (await started).shutdown();
      process.exit(0);
    } catch (error) {
      logger.error('process_shutdown_error', { error });
      process.exit(1);
    }
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      void stop(signal);
    });
  }
}

async function runLongRunning(command: LongRunningCommand): Promise<void> {
  const logger = createLogger(command.kind === 'api' ? 'api' : command.roles.join('+'));
  // Before `exitOnSignal`: nothing is open yet, so a signal may end the process at once.
  await waitForDatabase(parseDatabaseConfig(process.env).DATABASE_URL, logger);
  const started = startProcess(command);
  exitOnSignal(logger, started);
  await started;
}

async function main(): Promise<void> {
  const command = parseProcessCommand(process.argv.slice(2));
  switch (command.kind) {
    case 'migrate': {
      const { runMigrations } = await import('./migrate.js');
      await runMigrations(process.env);
      process.exit(0);
      break;
    }
    case 'check-readiness': {
      const { checkWorkerReadiness } = await import('./check-readiness.js');
      const ready = await checkWorkerReadiness(command.args, process.env);
      process.exit(ready ? 0 : 1);
      break;
    }
    default:
      await runLongRunning(command);
  }
}

main().catch((error: unknown) => {
  createLogger('boot').error('fatal_boot_error', { error });
  process.exit(1);
});
