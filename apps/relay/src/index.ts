import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { RegistryProvider } from '@app/chain';
import {
  checkDatabaseReadiness,
  createAppDataSource,
  createRedisClient,
  writeRedisProcessHeartbeat,
} from '@app/db';
import { createLogger, parseRelayConfig, type RelayConfig } from '@app/domain';
import { startProbeServer, type RunningProbeServer } from '@app/http';
import { LogEmailTransport, type EmailTransport } from '@app/notify';
import {
  CloudKmsKeyBackend,
  LocalDevKeyBackend,
  SigningService,
  type KeyBackend,
} from '@app/signing';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { Hex } from 'viem';
import { createGcpMetadataOidcProvider } from './oidc-token.js';
import { RelayEngine } from './relay-engine.js';

export * from './backoff.js';
export * from './host-limiter.js';
export * from './oidc-token.js';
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

export function createRelaySigningService(
  config: RelayConfig,
  registry: RegistryProvider,
  kmsBackend?: KeyBackend,
): SigningService | undefined {
  if (config.SIGNER_BACKEND === 'kms') {
    if (config.kmsWebhookKeyNames.length === 0) {
      return undefined;
    }
    const backend: KeyBackend = kmsBackend ?? new CloudKmsKeyBackend();
    return new SigningService({
      backend,
      registry: registry.client,
      webhookKeyIds: config.kmsWebhookKeyNames,
    });
  }

  if (config.localEvmPrivateKeys.length === 0) {
    return undefined;
  }

  const secp256k1Keys: Record<string, Hex> = {};
  const webhookKeyIds: string[] = [];
  config.localEvmPrivateKeys.forEach((rawKey, idx) => {
    const keyId = idx === 0 ? 'local-webhook' : `local-webhook-${String(idx)}`;
    secp256k1Keys[keyId] = (rawKey.startsWith('0x') ? rawKey : `0x${rawKey}`) as Hex;
    webhookKeyIds.push(keyId);
  });

  const backend = new LocalDevKeyBackend({
    secp256k1Keys,
    nodeEnv: config.NODE_ENV,
  });
  return new SigningService({
    backend,
    registry: registry.client,
    webhookKeyIds,
  });
}

export async function startRelayProcess(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: StartRelayProcessOverrides = {},
): Promise<RunningRelayProcess> {
  const config = parseRelayConfig(env);
  const instanceId = `relay-${randomUUID().slice(0, 8)}`;
  const logger = createLogger('relay', {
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

  const dataSource = createAppDataSource(config.DATABASE_URL);
  await dataSource.initialize();

  const redis = createRedisClient(config.REDIS_URL, {
    ...(config.REDIS_TLS_CA_CERT !== undefined ? { caCertPem: config.REDIS_TLS_CA_CERT } : {}),
  });

  const signingService = overrides.signingService ?? createRelaySigningService(config, registry);
  let engine: RelayEngine | undefined;
  if (signingService !== undefined) {
    const realtimeAuthTokenProvider =
      config.REALTIME_PUSH_URL !== undefined && config.REALTIME_PUSH_AUTH_MODE === 'gcp_oidc'
        ? createGcpMetadataOidcProvider(
            config.REALTIME_PUSH_AUDIENCE ?? config.REALTIME_PUSH_URL.replace(/\/+$/, ''),
          )
        : undefined;
    engine = new RelayEngine({
      dataSource,
      redis,
      redisUrl: config.REDIS_URL,
      ...(config.REDIS_TLS_CA_CERT !== undefined ? { redisCaCertPem: config.REDIS_TLS_CA_CERT } : {}),
      ...(config.REALTIME_PUSH_URL !== undefined ? { realtimePushUrl: config.REALTIME_PUSH_URL } : {}),
      ...(realtimeAuthTokenProvider !== undefined ? { realtimeAuthTokenProvider } : {}),
      ...(config.WEBHOOK_EGRESS_PROXY_URL !== undefined
        ? { egressProxyUrl: config.WEBHOOK_EGRESS_PROXY_URL }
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

  logger.info('relay_started', {
    probe_port: probes.port,
    signer_backend: config.SIGNER_BACKEND,
    egress_proxy_configured: config.WEBHOOK_EGRESS_PROXY_URL !== undefined,
    image_digest: config.IMAGE_DIGEST,
  });

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('relay_stopping');
    clearInterval(heartbeatTimer);
    if (engine !== undefined) {
      await engine.shutdown();
    }
    await probes.close();
    await Promise.allSettled([redis.quit(), dataSource.destroy()]);
  };

  return { config, instanceId, dataSource, redis, registry, engine, probes, shutdown };
}
