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
import { parseSweeperConfig, type SweeperConfig } from '@app/domain';
import { startProbeServer, type RunningProbeServer } from '@app/http';
import {
  CloudKmsKeyBackend,
  LocalDevKeyBackend,
  SigningService,
  type KeyBackend,
} from '@app/signing';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { Hex } from 'viem';
import type { DualSourcePriceReader } from './economics.js';
import type { EvmSweeperNetworkConfig } from './executors/evm.js';
import { SweeperNetworkWorker } from './worker.js';

export * from './economics.js';
export * from './executors/evm.js';
export * from './executors/solana-and-sui.js';
export * from './selector.js';
export * from './worker.js';

export interface StartSweeperProcessOverrides {
  readonly rpcConfig?: RpcConfigFile;
  readonly signingService?: SigningService;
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

function createSweeperSigningService(
  config: SweeperConfig,
  registry: RegistryProvider,
): SigningService | undefined {
  if (config.SIGNER_BACKEND === 'kms') {
    if (
      config.KMS_EVM_KEY_NAME === undefined &&
      config.KMS_SOLANA_KEY_NAME === undefined &&
      config.KMS_SUI_KEY_NAME === undefined
    ) {
      return undefined;
    }
    const backend: KeyBackend = new CloudKmsKeyBackend();
    return new SigningService({
      backend,
      registry: registry.client,
      ...(config.KMS_EVM_KEY_NAME !== undefined ? { evmKeyId: config.KMS_EVM_KEY_NAME } : {}),
      ...(config.KMS_SOLANA_KEY_NAME !== undefined
        ? { solanaKeyId: config.KMS_SOLANA_KEY_NAME }
        : {}),
      ...(config.KMS_SUI_KEY_NAME !== undefined ? { suiKeyId: config.KMS_SUI_KEY_NAME } : {}),
    });
  }

  const secpKeys: Record<string, Hex> = {};
  if (config.LOCAL_EVM_PRIVATE_KEY !== undefined && config.LOCAL_EVM_PRIVATE_KEY.length > 0) {
    secpKeys['local-evm'] = (
      config.LOCAL_EVM_PRIVATE_KEY.startsWith('0x')
        ? config.LOCAL_EVM_PRIVATE_KEY
        : `0x${config.LOCAL_EVM_PRIVATE_KEY}`
    ) as Hex;
  }
  if (config.LOCAL_SUI_PRIVATE_KEY !== undefined && config.LOCAL_SUI_PRIVATE_KEY.length > 0) {
    secpKeys['local-sui'] = (
      config.LOCAL_SUI_PRIVATE_KEY.startsWith('0x')
        ? config.LOCAL_SUI_PRIVATE_KEY
        : `0x${config.LOCAL_SUI_PRIVATE_KEY}`
    ) as Hex;
  }

  if (Object.keys(secpKeys).length === 0) {
    return undefined;
  }

  const backend = new LocalDevKeyBackend({
    secp256k1Keys: secpKeys,
    nodeEnv: config.NODE_ENV,
  });
  return new SigningService({
    backend,
    registry: registry.client,
    ...(secpKeys['local-evm'] !== undefined ? { evmKeyId: 'local-evm' } : {}),
    ...(secpKeys['local-sui'] !== undefined ? { suiKeyId: 'local-sui' } : {}),
  });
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

  const signingService = overrides.signingService ?? createSweeperSigningService(config, registry);
  const workers = new Map<string, SweeperNetworkWorker>();

  if (signingService !== undefined && rpcConfig !== undefined) {
    for (const caip2 of config.enabledNetworks) {
      const net = registry.client.getNetwork(caip2);
      const providers = rpcConfig.networks[caip2];
      if (net === undefined || providers === undefined || providers.length === 0) continue;

      const pool = new RpcProviderPool({ network: caip2, providers });
      const evmCfg =
        net.family === 'eip155'
          ? (overrides.evmNetworkConfigs?.[caip2] ?? {
              network: caip2,
              maxFeePerGasWei: 500_000_000_000n,
              priorityFeeFloorWei: 1_000_000n,
              priorityFeeCapWei: 50_000_000_000n,
              bumpAfterMs: 30_000,
              margin: config.SWEEPER_MARGIN,
              broadcastUrls: providers.map((p) => p.url),
            })
          : undefined;

      const worker = new SweeperNetworkWorker({
        network: caip2,
        dataSource,
        pool,
        registry: registry.client,
        signingService,
        holderId: instanceId,
        pollIntervalMs: config.SWEEPER_POLL_MS,
        ...(evmCfg !== undefined ? { evmConfig: evmCfg } : {}),
        ...(overrides.priceReader !== undefined ? { priceReader: overrides.priceReader } : {}),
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
    for (const worker of workers.values()) {
      await worker.stop();
    }
    await probes.close();
    await Promise.allSettled([redis.quit(), dataSource.destroy()]);
  };

  return { config, instanceId, dataSource, redis, registry, workers, probes, shutdown };
}
