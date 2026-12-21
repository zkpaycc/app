import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { RegistryProvider } from '@app/chain';
import { checkDatabaseReadiness, createAppDataSource, writeRedisProcessHeartbeat } from '@app/db';
import { parseRelayConfig, type RelayConfig } from '@app/domain';
import { startProbeServer, type RunningProbeServer } from '@app/http';
import { LogEmailTransport, type EmailTransport } from '@app/notify';
import {
  CloudKmsKeyBackend,
  LocalDevKeyBackend,
  SigningService,
  type KeyBackend,
} from '@app/signing';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { Hex } from 'viem';
import { RelayEngine } from './relay-engine.js';

export * from './backoff.js';
export * from './host-limiter.js';
export * from './relay-engine.js';

export interface StartRelayProcessOverrides {
  readonly signingService?: SigningService;
  readonly emailTransport?: EmailTransport;
  readonly shutdownGraceMs?: number;
}

export interface RunningRelayProcess {
  readonly config: RelayConfig;
  readonly instanceId: string;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryProvider;
  readonly engine: RelayEngine | undefined;
  readonly probes: RunningProbeServer;
  shutdown(): Promise<void>;
}

function createRelaySigningService(
  config: RelayConfig,
  registry: RegistryProvider,
): SigningService | undefined {
  if (config.SIGNER_BACKEND === 'kms') {
    if (config.KMS_WEBHOOK_KEY_NAME === undefined || config.KMS_WEBHOOK_KEY_NAME.length === 0) {
      return undefined;
    }
    const backend: KeyBackend = new CloudKmsKeyBackend();
    return new SigningService({
      backend,
      registry: registry.client,
      webhookKeyIds: [config.KMS_WEBHOOK_KEY_NAME],
    });
  }

  if (config.LOCAL_EVM_PRIVATE_KEY === undefined || config.LOCAL_EVM_PRIVATE_KEY.length === 0) {
    return undefined;
  }

  const keyHex = (
    config.LOCAL_EVM_PRIVATE_KEY.startsWith('0x')
      ? config.LOCAL_EVM_PRIVATE_KEY
      : `0x${config.LOCAL_EVM_PRIVATE_KEY}`
  ) as Hex;

  const backend = new LocalDevKeyBackend({
    secp256k1Keys: { 'local-webhook': keyHex },
    nodeEnv: config.NODE_ENV,
  });
  return new SigningService({
    backend,
    registry: registry.client,
    webhookKeyIds: ['local-webhook'],
  });
}

export async function startRelayProcess(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: StartRelayProcessOverrides = {},
): Promise<RunningRelayProcess> {
  const config = parseRelayConfig(env);
  const instanceId = `relay-${randomUUID().slice(0, 8)}`;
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

  const signingService = overrides.signingService ?? createRelaySigningService(config, registry);
  let engine: RelayEngine | undefined;
  if (signingService !== undefined) {
    engine = new RelayEngine({
      dataSource,
      redis,
      redisUrl: config.REDIS_URL,
      ...(config.REALTIME_PUSH_URL !== undefined ? { realtimePushUrl: config.REALTIME_PUSH_URL } : {}),
      ...(config.REALTIME_PUSH_SECRET !== undefined
        ? { realtimePushSecret: config.REALTIME_PUSH_SECRET }
        : {}),
      signingService,
      emailTransport: overrides.emailTransport ?? new LogEmailTransport(),
      maxConcurrency: config.RELAY_MAX_CONCURRENCY,
      pollIntervalMs: config.RELAY_POLL_MS,
      allowHttpLocalhost: config.RELAY_ALLOW_HTTP_LOCALHOST,
      nodeEnv: config.NODE_ENV,
      databaseUrlForListen: config.DATABASE_URL,
      ...(overrides.shutdownGraceMs !== undefined
        ? { shutdownGraceMs: overrides.shutdownGraceMs }
        : {}),
    });
    await engine.start();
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
        role: 'relay',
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
    role: 'relay',
    port: config.PROBE_PORT,
    checkReady,
  });

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(heartbeatTimer);
    if (engine !== undefined) {
      await engine.shutdown();
    }
    await probes.close();
    await Promise.allSettled([redis.quit(), dataSource.destroy()]);
  };

  return { config, instanceId, dataSource, redis, registry, engine, probes, shutdown };
}
