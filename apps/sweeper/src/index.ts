import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import {
  RegistryProvider,
  RpcProviderPool,
  parseRpcConfigFile,
  validateRpcConfigForEnabledNetworks,
  type RpcConfigFile,
} from '@app/chain';
import {
  ZKPAY_QUEUES,
  checkDatabaseReadiness,
  createAppDataSource,
  parseBullMqConnection,
  writeRedisProcessHeartbeat,
  type PrefundJobData,
} from '@app/db';
import { parseSweeperConfig, type SweeperConfig } from '@app/domain';
import { startProbeServer, type RunningProbeServer } from '@app/http';
import {
  createSweeperSigningServiceFromEnv,
  type SigningService,
} from '@app/signing';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { DualSourcePriceReader } from './economics.js';
import type { FamilySweepExecutor } from './executors/contract.js';
import type { EvmSweeperNetworkConfig } from './executors/evm.js';
import { SolanaSweepExecutor, type SolanaPrefundExecutor } from './executors/solana-and-sui.js';
import { createSweepExecutor } from './families/index.js';
import { SweeperNetworkWorker } from './worker.js';

export * from './economics.js';
export * from './executors/contract.js';
export * from './executors/evm.js';
export * from './executors/solana-and-sui.js';
export * from './families/index.js';
export * from './selector.js';
export * from './worker.js';

export interface StartSweeperProcessOverrides {
  readonly rpcConfig?: RpcConfigFile;
  readonly signingService?: SigningService;
  readonly executorOverrides?: Readonly<Record<string, FamilySweepExecutor>>;
  readonly evmNetworkConfigs?: Readonly<Record<string, EvmSweeperNetworkConfig>>;
  readonly priceReader?: DualSourcePriceReader;
}

export interface RunningSweeperProcess {
  readonly config: SweeperConfig;
  readonly instanceId: string;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryProvider;
  readonly workers: ReadonlyMap<string, SweeperNetworkWorker>;
  readonly probes: RunningProbeServer;
  shutdown(): Promise<void>;
}

export async function startSweeperProcess(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: StartSweeperProcessOverrides = {},
): Promise<RunningSweeperProcess> {
  const config = parseSweeperConfig(env);
  const instanceId = `sweeper-${randomUUID().slice(0, 8)}`;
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

  if (config.enabledNetworks.length > 0 && rpcConfig !== undefined) {
    validateRpcConfigForEnabledNetworks(rpcConfig, config.enabledNetworks);
  }

  const dataSource = createAppDataSource(config.DATABASE_URL);
  await dataSource.initialize();

  const redis = new Redis(config.REDIS_URL, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    lazyConnect: false,
  });

  const signingService =
    overrides.signingService ??
    createSweeperSigningServiceFromEnv({
      env,
      nodeEnv: config.NODE_ENV,
      signerBackend: config.SIGNER_BACKEND,
      registry: registry.client,
    });
  const workers = new Map<string, SweeperNetworkWorker>();
  const prefundExecutors = new Map<string, SolanaPrefundExecutor>();

  if (signingService !== undefined && rpcConfig !== undefined) {
    for (const caip2 of config.enabledNetworks) {
      const net = registry.client.getNetwork(caip2);
      const providers = rpcConfig.networks[caip2];
      if (net === undefined || providers === undefined || providers.length === 0) continue;

      const pool = new RpcProviderPool({ network: caip2, providers });
      const executor =
        overrides.executorOverrides?.[caip2] ??
        createSweepExecutor(net.family, {
          network: caip2,
          dataSource,
          redis,
          redisUrl: config.REDIS_URL,
          pool,
          providers,
          registry: registry.client,
          signingService,
          margin: config.SWEEPER_MARGIN,
          ...(overrides.priceReader !== undefined ? { priceReader: overrides.priceReader } : {}),
          ...(overrides.evmNetworkConfigs !== undefined
            ? { evmNetworkConfigs: overrides.evmNetworkConfigs }
            : {}),
        });

      if (executor instanceof SolanaSweepExecutor) {
        prefundExecutors.set(caip2, executor.prefund);
      }

      const worker = new SweeperNetworkWorker({
        network: caip2,
        dataSource,
        redis,
        redisUrl: config.REDIS_URL,
        pool,
        registry: registry.client,
        signingService,
        holderId: instanceId,
        pollIntervalMs: config.SWEEPER_POLL_MS,
        ...(executor !== undefined ? { executor } : {}),
        ...(overrides.priceReader !== undefined ? { priceReader: overrides.priceReader } : {}),
      });
      workers.set(caip2, worker);
      await worker.start();
    }
  }

  // Single BullMQ 6 worker on `zkpay-prefunds` routing by `job.data.network` across all enabled Solana networks
  let prefundWorker: Worker<PrefundJobData> | undefined;
  if (prefundExecutors.size > 0) {
    prefundWorker = new Worker<PrefundJobData>(
      ZKPAY_QUEUES.prefunds,
      async (job) => {
        const handler = prefundExecutors.get(job.data.network);
        if (handler !== undefined) {
          await handler.processPrefundJob(job.data);
        }
      },
      {
        connection: parseBullMqConnection(config.REDIS_URL),
        concurrency: 4,
      },
    );
    await prefundWorker.waitUntilReady();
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
        role: 'sweeper',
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
    role: 'sweeper',
    port: config.PROBE_PORT,
    checkReady,
  });

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(heartbeatTimer);
    if (prefundWorker !== undefined) {
      await prefundWorker.close().catch(() => {});
    }
    for (const worker of workers.values()) {
      await worker.stop();
    }
    await probes.close();
    await Promise.allSettled([redis.quit(), dataSource.destroy()]);
  };

  return { config, instanceId, dataSource, redis, registry, workers, probes, shutdown };
}
