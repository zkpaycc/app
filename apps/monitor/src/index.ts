import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import {
  RegistryProvider,
  RpcProviderPool,
  createPoolReaderForFamily,
  resolveRpcConfigForNetworks,
  validateRpcConfigForEnabledNetworks,
  type RpcConfigFile,
} from '@app/chain';
import {
  checkDatabaseReadiness,
  createAppDataSource,
  createRedisClient,
  writeRedisProcessHeartbeat,
} from '@app/db';
import { createLogger, getFamilySpec, parseMonitorConfig, type MonitorConfig } from '@app/domain';
import { startProbeServer, type RunningProbeServer } from '@app/http';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { ChainWatchRunner, type ChainWatchTarget } from './chain-watch.js';
import type { FamilyAdapter } from './families/adapter.js';
import { createMonitorAdapter } from './families/index.js';
import { seedWatchIdsFromFile } from './selfhost.js';
import { WatchSetManager } from './store.js';
import { BlockFollowerWorker } from './worker.js';

export * from './bloom.js';
export * from './chain-watch.js';
export * from './families/adapter.js';
export * from './families/evm.js';
export * from './families/index.js';
export * from './families/solana.js';
export * from './families/sui.js';
export * from './selfhost.js';
export * from './store.js';
export * from './worker.js';

export interface StartMonitorProcessOverrides {
  readonly rpcConfig?: RpcConfigFile;
  readonly adapterOverrides?: Readonly<Record<string, FamilyAdapter>>;
  readonly pollIntervalMs?: number;
  readonly startBlockNumber?: bigint;
  readonly checkpointIntervalBlocks?: number;
  readonly disableChainWatch?: boolean;
}

export interface RunningMonitorProcess {
  readonly config: MonitorConfig;
  readonly instanceId: string;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryProvider;
  readonly workers: ReadonlyMap<string, BlockFollowerWorker>;
  readonly watchManagers: ReadonlyMap<string, WatchSetManager>;
  readonly probes: RunningProbeServer;
  shutdown(): Promise<void>;
}

/**
 * Registry-driven monitor process (`MON-01`, `D-97`):
 * creates one `BlockFollowerWorker` per enabled registry network dynamically from the snapshot +
 * RPC config. Adding a new network requires only registry + RPC config, zero worker classes or
 * switch cases.
 */
export async function startMonitorProcess(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: StartMonitorProcessOverrides = {},
): Promise<RunningMonitorProcess> {
  const config = parseMonitorConfig(env);
  const instanceId = `monitor-${randomUUID().slice(0, 8)}`;
  const logger = createLogger('monitor', {
    minLevel: config.NODE_ENV === 'test' ? 'error' : 'info',
    bindings: { instance_id: instanceId },
  });
  const registry = new RegistryProvider({
    ...(config.REGISTRY_OVERRIDE_PATH !== undefined
      ? { overridePath: config.REGISTRY_OVERRIDE_PATH }
      : {}),
    nodeEnv: config.NODE_ENV,
    enabledNetworks: config.enabledNetworks,
    testnetOnly: config.testnetOnly,
  });

  const rpcConfig =
    overrides.rpcConfig ??
    resolveRpcConfigForNetworks({
      ...(config.RPC_CONFIG_JSON !== undefined ? { rpcConfigJson: config.RPC_CONFIG_JSON } : {}),
      ...(config.RPC_CONFIG_PATH !== undefined ? { rpcConfigPath: config.RPC_CONFIG_PATH } : {}),
      enabledNetworks: config.enabledNetworks,
    });

  if (config.enabledNetworks.length > 0 && overrides.adapterOverrides === undefined) {
    if (rpcConfig === undefined) {
      throw new Error(
        `Monitor boot error: RPC_CONFIG_JSON or RPC_CONFIG_PATH is required when ENABLED_NETWORKS is set (${config.enabledNetworks.join(', ')})`,
      );
    }
    validateRpcConfigForEnabledNetworks(rpcConfig, config.enabledNetworks);
  }

  const dataSource = createAppDataSource(config.DATABASE_URL);
  await dataSource.initialize();

  const redis = createRedisClient(config.REDIS_URL, {
    ...(config.REDIS_TLS_CA_CERT !== undefined ? { caCertPem: config.REDIS_TLS_CA_CERT } : {}),
  });

  const poolsByNetwork = new Map<string, RpcProviderPool>();
  const readersByNetwork = new Map<string, unknown>();
  if (rpcConfig !== undefined) {
    for (const caip2 of config.enabledNetworks) {
      const net = registry.client.getNetwork(caip2);
      const providers = rpcConfig.networks[caip2];
      if (net === undefined || providers === undefined || providers.length === 0) continue;
      const pool = new RpcProviderPool({ network: caip2, providers });
      poolsByNetwork.set(caip2, pool);
      const reader = createPoolReaderForFamily(net.family, pool);
      if (reader !== undefined) {
        readersByNetwork.set(caip2, reader);
      }
    }
  }

  if (config.WATCH_IDS_PATH !== undefined) {
    const seeded = await seedWatchIdsFromFile({
      filePath: config.WATCH_IDS_PATH,
      dataSource,
      registry,
      readers: readersByNetwork,
    });
    logger.info('monitor_watch_ids_seeded', {
      loaded: seeded.loaded,
      inserted: seeded.inserted,
      skipped: seeded.skipped,
    });
  }

  const watchManagers = new Map<string, WatchSetManager>();
  const workers = new Map<string, BlockFollowerWorker>();
  const chainWatchTargets: ChainWatchTarget[] = [];

  const getOrCreateWatchManager = async (
    family: string,
    network: string,
  ): Promise<WatchSetManager> => {
    const sharedAcrossNetworks =
      getFamilySpec(family)?.capabilities.sharedWatchSetAcrossNetworks === true;
    const key = sharedAcrossNetworks ? family : network;
    let wm = watchManagers.get(key);
    if (wm === undefined) {
      wm = new WatchSetManager({
        dataSource,
        family,
        ...(sharedAcrossNetworks ? {} : { networkFilter: network }),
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
      const pool = poolsByNetwork.get(caip2);
      if (providers !== undefined && providers.length > 0 && pool !== undefined) {
        chainWatchTargets.push({ network: caip2, family: net.family, pool });
        adapter = createMonitorAdapter(net.family, {
          network: caip2,
          pool,
          providers,
          registry: registry.client,
        });
      }
    }

    if (adapter === undefined) continue;

    const worker = new BlockFollowerWorker({
      adapter,
      dataSource,
      redis,
      watch,
      registry: registry.client,
      holderId: instanceId,
      finalHeadPollIntervalMs: 15_000,
      checkpointIntervalBlocks: overrides.checkpointIntervalBlocks ?? 25,
      ...(overrides.pollIntervalMs !== undefined ? { pollIntervalMs: overrides.pollIntervalMs } : {}),
      ...(overrides.startBlockNumber !== undefined
        ? { startBlockNumber: overrides.startBlockNumber }
        : {}),
    });
    workers.set(caip2, worker);
    await worker.start();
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
      await writeRedisProcessHeartbeat(redis, {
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

  const chainWatch =
    overrides.disableChainWatch !== true && chainWatchTargets.length > 0
      ? new ChainWatchRunner({
          targets: chainWatchTargets,
          registry: registry.client,
          logger: logger.child({ component: 'chain-watch' }),
        })
      : undefined;
  chainWatch?.start();

  const probes = await startProbeServer({
    role: 'monitor',
    port: config.PROBE_PORT,
    checkReady,
  });

  logger.info('monitor_started', {
    probe_port: probes.port,
    networks: [...workers.keys()],
    image_digest: config.IMAGE_DIGEST,
  });

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('monitor_stopping');
    chainWatch?.stop();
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
