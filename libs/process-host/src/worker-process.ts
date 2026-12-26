import { randomUUID } from 'node:crypto';
import { checkDatastores, writeRedisProcessHeartbeat, type DatastoreReadiness } from '@app/db';
import { createLogger, repeat, type StructuredLogger, type WorkerConfig } from '@app/domain';
import { startProbeServer, type ReadinessResult, type RunningProbeServer } from '@app/http';
import type { ProcessModule } from './process-module.js';
import { openProcessResources, type ProcessResources } from './resources.js';
import { reasonOf, stopAll, type StopTask } from './stop-all.js';

const HEARTBEAT_INTERVAL_MS = 5_000;
/** Longer than any check takes that ends at all. */
const HANGS_AFTER_MS = 120_000;
// Together these stay inside the 10 s Cloud Run allows between SIGTERM and SIGKILL.
const MODULE_STOP_TIMEOUT_MS = 8_000;
const RESOURCE_CLOSE_TIMEOUT_MS = 1_000;

export interface WorkerProcessOptions {
  readonly moduleStopTimeoutMs?: number;
  readonly heartbeatMs?: number;
  readonly hangsAfterMs?: number;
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
  private readonly heartbeats = new AbortController();
  private checkedAt = performance.now();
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
    resources.redis.on('error', (error) => {
      this.logger.warn('redis_connection_failed', { error });
    });
  }

  async start(): Promise<RunningProbeServer> {
    await this.startModules();
    this.startHeartbeats();
    this.probes = await startProbeServer({
      role: this.name,
      port: this.config.PROBE_PORT,
      isAlive: () => this.isAlive(),
      checkReady: () => this.checkReady(),
      onError: (error) => {
        this.logger.error('readiness_check_failed', { error });
      },
    });
    this.logger.info('worker_process_started', {
      roles: this.modules.map((module) => module.role),
      probe_port: this.probes.port,
      image_tag: this.config.IMAGE_TAG,
    });
    return this.probes;
  }

  shutdown(): Promise<void> {
    this.stopped ??= this.stop();
    return this.stopped;
  }

  private startHeartbeats(): void {
    const everyMs = this.options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
    void repeat(() => this.beat(), {
      everyMs,
      longestWaitMs: everyMs,
      signal: this.heartbeats.signal,
      onError: (error) => {
        this.logger.error('heartbeat_failed', { error });
      },
    });
  }

  private isAlive(): boolean {
    return performance.now() - this.checkedAt < (this.options.hangsAfterMs ?? HANGS_AFTER_MS);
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
    this.heartbeats.abort();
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
    const datastores = await this.checkDatastores();
    const roles = this.modules.map((module) => [module.role, { ok: module.isReady() }] as const);
    return {
      ok: this.stopped === undefined && datastores.ok && roles.every(([, { ok }]) => ok),
      checks: { ...datastores.checks, ...Object.fromEntries(roles) },
    };
  }

  private checkDatastores(): Promise<DatastoreReadiness> {
    return checkDatastores({ ...this.resources, logger: this.logger });
  }

  private async beat(): Promise<void> {
    const datastores = await this.checkDatastores();
    this.checkedAt = performance.now();
    // A missed heartbeat needs no handling here: it expires in Redis and /readyz reports the cause.
    await Promise.allSettled(
      this.modules.map((module) =>
        writeRedisProcessHeartbeat(this.resources.redis, {
          role: module.role,
          instanceId: this.instanceIdOf(module),
          imageTag: this.config.IMAGE_TAG,
          ready: datastores.ok && module.isReady(),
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
