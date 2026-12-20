import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { RegistryProvider } from '@app/chain';
import { checkDatabaseReadiness, createAppDataSource, upsertProcessHeartbeat } from '@app/db';
import { parseMonitorConfig, type MonitorConfig } from '@app/domain';
import { startProbeServer, type RunningProbeServer } from '@app/http';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';

export interface RunningMonitorProcess {
  readonly config: MonitorConfig;
  readonly instanceId: string;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryProvider;
  readonly probes: RunningProbeServer;
  shutdown(): Promise<void>;
}

export async function startMonitorProcess(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<RunningMonitorProcess> {
  const config = parseMonitorConfig(env);
  const instanceId = `monitor-${randomUUID().slice(0, 8)}`;
  const registry = new RegistryProvider({
    ...(config.REGISTRY_OVERRIDE_PATH !== undefined
      ? { overridePath: config.REGISTRY_OVERRIDE_PATH }
      : {}),
    nodeEnv: config.NODE_ENV,
    enabledNetworks: config.enabledNetworks,
  });

  const dataSource = createAppDataSource(config.DATABASE_URL);
  await dataSource.initialize();

  const redis = new Redis(config.REDIS_URL, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    lazyConnect: false,
  });

  let shuttingDown = false;

  const checkReady = async (): Promise<{
    readonly ok: boolean;
    readonly checks: Record<string, { readonly ok: boolean; readonly detail?: string }>;
  }> => {
    const db = await checkDatabaseReadiness(dataSource);
    let redisOk = false;
    let redisDetail: string | undefined;
    try {
      await redis.ping();
      redisOk = true;
    } catch (err) {
      redisDetail = err instanceof Error ? err.message : 'redis_ping_failed';
    }
    return {
      ok: !shuttingDown && db.ok && redisOk,
      checks: {
        postgres: { ok: db.ok, ...(db.reason !== undefined ? { detail: db.reason } : {}) },
        redis: { ok: redisOk, ...(redisDetail !== undefined ? { detail: redisDetail } : {}) },
      },
    };
  };

  const beat = async (): Promise<void> => {
    try {
      const readiness = await checkReady();
      await upsertProcessHeartbeat(dataSource.manager, {
        role: 'monitor',
        instanceId,
        imageDigest: config.IMAGE_DIGEST,
        ready: readiness.ok,
      });
    } catch {
      // Heartbeat failure is surfaced by stale timestamp / /readyz
    }
  };

  await beat();
  const heartbeatTimer = setInterval(() => {
    void beat();
  }, 5_000);
  heartbeatTimer.unref();

  const probes = await startProbeServer({
    role: 'monitor',
    port: config.PROBE_PORT,
    checkReady,
  });

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(heartbeatTimer);
    await probes.close();
    await Promise.allSettled([redis.quit(), dataSource.destroy()]);
  };

  return { config, instanceId, dataSource, redis, registry, probes, shutdown };
}
