import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import {
  RegistryProvider,
  RpcProviderPool,
  parseRpcConfigFile,
  validateRpcConfigForEnabledNetworks,
  type RpcConfigFile,
} from '@app/chain';
import { checkDatabaseReadiness, createAppDataSource, upsertProcessHeartbeat } from '@app/db';
import { parseMonitorConfig, type MonitorConfig } from '@app/domain';
import { startProbeServer, type RunningProbeServer } from '@app/http';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { FamilyAdapter } from './families/adapter.js';
import { EvmMonitorAdapter } from './families/evm.js';
import { SolanaMonitorAdapter } from './families/solana.js';
import { SuiMonitorAdapter } from './families/sui.js';
import { WatchSetManager } from './store.js';
import { AddressPollerWorker, BlockFollowerWorker } from './worker.js';

export * from './bloom.js';
export * from './families/adapter.js';
export * from './families/evm.js';
export * from './families/solana.js';
export * from './families/sui.js';
export * from './store.js';
export * from './worker.js';

export interface StartMonitorProcessOverrides {
  readonly rpcConfig?: RpcConfigFile;
  readonly adapterOverrides?: Readonly<Record<string, FamilyAdapter>>;
  readonly pollIntervalMs?: number;
  readonly startBlockNumber?: bigint;
}

export interface RunningMonitorProcess {
  readonly config: MonitorConfig;
  readonly instanceId: string;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryProvider;
  readonly workers: ReadonlyMap<string, BlockFollowerWorker | AddressPollerWorker>;
  readonly watchManagers: ReadonlyMap<string, WatchSetManager>;
  readonly probes: RunningProbeServer;
  shutdown(): Promise<void>;
}

/**
 * Registry-driven monitor process (`MON-01`, `D-97`):
 * creates one worker per enabled registry network dynamically from the snapshot + RPC config.
 * Adding a new network requires only registry + RPC config, zero worker classes or switch cases.
 */
export async function startMonitorProcess(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: StartMonitorProcessOverrides = {},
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

  const rpcConfig =
    overrides.rpcConfig ??
    (config.RPC_CONFIG_PATH !== undefined ? parseRpcConfigFile(config.RPC_CONFIG_PATH) : undefined);

  if (config.enabledNetworks.length > 0 && overrides.adapterOverrides === undefined) {
    if (rpcConfig === undefined) {
      throw new Error(
        `Monitor boot error: RPC_CONFIG_PATH is required when ENABLED_NETWORKS is set (${config.enabledNetworks.join(', ')})`,
      );
    }
    validateRpcConfigForEnabledNetworks(rpcConfig, config.enabledNetworks);
  }

  const dataSource = createAppDataSource(config.DATABASE_URL);
  await dataSource.initialize();

  const redis = new Redis(config.REDIS_URL, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    lazyConnect: false,
  });

  const watchManagers = new Map<string, WatchSetManager>();
  const workers = new Map<string, BlockFollowerWorker | AddressPollerWorker>();

  const getOrCreateWatchManager = async (
    family: string,
    network: string,
  ): Promise<WatchSetManager> => {
    // EVM shares ONE watch set across all eip155 networks for automatic wrong-network detection (`MON-05`)
    const key = family === 'eip155' ? 'eip155' : network;
    let wm = watchManagers.get(key);
    if (wm === undefined) {
      wm = new WatchSetManager({
        dataSource,
        family,
        ...(family === 'eip155' ? {} : { networkFilter: network }),
      });
      await wm.reload();
      await wm.startListening(config.DATABASE_URL);
      watchManagers.set(key, wm);
    }
    return wm;
  };

  for (const caip2 of config.enabledNetworks) {
    const net = registry.client.getNetwork(caip2);
    if (net === undefined) continue;

    const watch = await getOrCreateWatchManager(net.family, caip2);
    let adapter = overrides.adapterOverrides?.[caip2];

    if (adapter === undefined && rpcConfig !== undefined) {
      const providers = rpcConfig.networks[caip2];
      if (providers !== undefined && providers.length > 0) {
        const pool = new RpcProviderPool({ network: caip2, providers });
        if (net.family === 'eip155') {
          adapter = new EvmMonitorAdapter({
            network: caip2,
            pool,
            registry: registry.client,
            enableTraces: providers.some((p) => p.capabilities.trace),
          });
        } else if (net.family === 'solana') {
          adapter = new SolanaMonitorAdapter({
            network: caip2,
            pool,
            registry: registry.client,
          });
        } else if (net.family === 'sui') {
          adapter = new SuiMonitorAdapter({ network: caip2, pool, registry: registry.client });
        }
      }
    }

    if (adapter === undefined) continue;

    if (adapter.mode === 'address_poller') {
      const worker = new AddressPollerWorker({
        adapter,
        dataSource,
        watch,
        registry: registry.client,
        holderId: instanceId,
        ...(overrides.pollIntervalMs !== undefined ? { pollIntervalMs: overrides.pollIntervalMs } : {}),
      });
      workers.set(caip2, worker);
      await worker.start();
    } else {
      const worker = new BlockFollowerWorker({
        adapter,
        dataSource,
        watch,
        registry: registry.client,
        holderId: instanceId,
        finalHeadPollIntervalMs: 15_000,
        ...(overrides.pollIntervalMs !== undefined ? { pollIntervalMs: overrides.pollIntervalMs } : {}),
        ...(overrides.startBlockNumber !== undefined
          ? { startBlockNumber: overrides.startBlockNumber }
          : {}),
      });
      workers.set(caip2, worker);
      await worker.start();
    }
  }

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
    for (const worker of workers.values()) {
      await worker.stop();
    }
    for (const wm of watchManagers.values()) {
      await wm.stopListening();
    }
    await probes.close();
    await Promise.allSettled([redis.quit(), dataSource.destroy()]);
  };

  return { config, instanceId, dataSource, redis, registry, workers, watchManagers, probes, shutdown };
}
