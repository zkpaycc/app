import { randomUUID } from 'node:crypto';
import { checkDatabaseReadiness, writeRedisProcessHeartbeat } from '@app/db';
import { createLogger, type StructuredLogger, type WorkerConfig } from '@app/domain';
import { startProbeServer, type ReadinessResult, type RunningProbeServer } from '@app/http';
import type { Redis } from 'ioredis';
import type { ProcessModule } from './process-module.js';
import { openProcessResources, type ProcessResources } from './resources.js';
import { reasonOf, stopAll, type StopTask } from './stop-all.js';

const HEARTBEAT_INTERVAL_MS = 5_000;
// Together these stay inside the 10 s Cloud Run allows between SIGTERM and SIGKILL.
const MODULE_STOP_TIMEOUT_MS = 8_000;
const RESOURCE_CLOSE_TIMEOUT_MS = 1_000;

export interface WorkerProcessOptions {
  readonly moduleStopTimeoutMs?: number;
}

export interface RunningWorkerProcess extends ProcessResources {
  readonly probes: RunningProbeServer;
  shutdown(): Promise<void>;
}

export async function startWorkerProcess(
  config: WorkerConfig,
  modules: readonly ProcessModule[],
  options: WorkerProcessOptions = {},
): Promise<RunningWorkerProcess> {
  const host = new WorkerProcess(config, modules, await openProcessResources(config), options);
  try {
    const probes = await host.start();
    return { ...host.resources, probes, shutdown: () => host.shutdown() };
  } catch (startError) {
    await host.shutdown().catch(() => {});
    throw startError;
  }
}

class WorkerProcess {
  private readonly name: string;
  private readonly instanceSuffix = randomUUID().slice(0, 8);
  private readonly logger: StructuredLogger;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private probes: RunningProbeServer | undefined;
  private stopped: Promise<void> | undefined;

  constructor(
    private readonly config: WorkerConfig,
    private readonly modules: readonly ProcessModule[],
    readonly resources: ProcessResources,
    private readonly options: WorkerProcessOptions,
  ) {
    this.name = modules.map((module) => module.role).join('+');
    this.logger = this.createRoleLogger(this.name);
  }

  async start(): Promise<RunningProbeServer> {
    await this.startModules();
    await this.beat();
    this.heartbeatTimer = setInterval(() => {
      void this.beat();
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();

    this.probes = await startProbeServer({
      role: this.name,
      port: this.config.PROBE_PORT,
      checkReady: () => this.checkReady(),
    });
    this.logger.info('worker_process_started', {
      roles: this.modules.map((module) => module.role),
      probe_port: this.probes.port,
      image_digest: this.config.IMAGE_DIGEST,
    });
    return this.probes;
  }

  shutdown(): Promise<void> {
    this.stopped ??= this.stop();
    return this.stopped;
  }

  /** Waits for every start to settle, so a failure never leaves another module half started. */
  private async startModules(): Promise<void> {
    const starts = await Promise.allSettled(
      this.modules.map((module) =>
        module.start({
          ...this.resources,
          instanceId: this.instanceIdOf(module),
          logger: this.createRoleLogger(module.role, this.instanceIdOf(module)),
        }),
      ),
    );
    for (const [index, start] of starts.entries()) {
      if (start.status === 'rejected') {
        const role = this.modules[index]?.role ?? 'unknown';
        throw new Error(`Module ${role} failed to start: ${reasonOf(start.reason)}`, {
          cause: start.reason,
        });
      }
    }
  }

  private async stop(): Promise<void> {
    this.logger.info('worker_process_stopping');
    clearInterval(this.heartbeatTimer);
    const { dataSource, redis } = this.resources;
    const failures = [
      await this.stopAndLog(
        this.modules.map((module) => ({ name: module.role, stop: () => module.stop() })),
        this.options.moduleStopTimeoutMs ?? MODULE_STOP_TIMEOUT_MS,
      ),
      await this.stopAndLog(
        [
          { name: 'probe server', stop: () => this.probes?.close() ?? Promise.resolve() },
          { name: 'redis', stop: () => redis.quit() },
          { name: 'postgres', stop: () => dataSource.destroy() },
        ],
        RESOURCE_CLOSE_TIMEOUT_MS,
      ),
    ].filter((failure) => failure !== undefined);
    if (failures.length > 0) {
      throw new AggregateError(failures, `Process ${this.name} did not stop cleanly`);
    }
  }

  private async stopAndLog(
    tasks: readonly StopTask[],
    timeoutMs: number,
  ): Promise<unknown> {
    try {
      await stopAll(tasks, timeoutMs);
      return undefined;
    } catch (error) {
      this.logger.error('worker_process_stop_failed', { error });
      return error;
    }
  }

  private async checkReady(): Promise<ReadinessResult> {
    const shared = await this.checkSharedResources();
    const checks: Record<string, { ok: boolean; detail?: string }> = { ...shared.checks };
    for (const module of this.modules) {
      checks[module.role] = { ok: module.isReady() };
    }
    return { ok: shared.ok && this.modules.every((module) => module.isReady()), checks };
  }

  private async checkSharedResources(): Promise<ReadinessResult> {
    const [database, redis] = await Promise.all([
      checkDatabaseReadiness(this.resources.dataSource),
      checkRedisReadiness(this.resources.redis),
    ]);
    return {
      ok: this.stopped === undefined && database.ok && redis.ok,
      checks: {
        postgres: {
          ok: database.ok,
          ...(database.reason !== undefined ? { detail: database.reason } : {}),
        },
        redis,
      },
    };
  }

  private async beat(): Promise<void> {
    const shared = await this.checkSharedResources();
    // A missed heartbeat needs no handling here: it expires in Redis and /readyz reports the cause.
    await Promise.allSettled(
      this.modules.map((module) =>
        writeRedisProcessHeartbeat(this.resources.redis, {
          role: module.role,
          instanceId: this.instanceIdOf(module),
          imageDigest: this.config.IMAGE_DIGEST,
          ready: shared.ok && module.isReady(),
        }),
      ),
    );
  }

  private instanceIdOf(module: ProcessModule): string {
    return `${module.role}-${this.instanceSuffix}`;
  }

  private createRoleLogger(service: string, instanceId?: string): StructuredLogger {
    return createLogger(service, {
      minLevel: this.config.NODE_ENV === 'test' ? 'error' : 'info',
      ...(instanceId !== undefined ? { bindings: { instance_id: instanceId } } : {}),
    });
  }
}

async function checkRedisReadiness(
  redis: Redis,
): Promise<{ readonly ok: boolean; readonly detail?: string }> {
  try {
    await redis.ping();
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: reasonOf(err) };
  }
}
