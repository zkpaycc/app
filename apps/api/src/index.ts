import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { RegistryProvider } from '@app/chain';
import { createAppDataSource, createIdleRetiringRedisClient } from '@app/db';
import { createLogger, parseApiConfig, type ApiConfig } from '@app/domain';
import type { INestApplication } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { createApiNestApp } from './api-app.js';
import { ApiRuntimeService, type ApiRuntimeOptions } from './runtime/api-runtime.service.js';

export { createApiNestApp } from './api-app.js';
export { ApiRuntimeService, type ApiRuntimeOptions } from './runtime/api-runtime.service.js';

export interface RunningApiApp {
  readonly app: INestApplication;
  readonly config: ApiConfig;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly subscriberRedis: Redis | undefined;
  readonly registry: RegistryProvider;
  readonly runtime: ApiRuntimeService;
  readonly port: number;
  shutdown(): Promise<void>;
}

export type StartApiProcessOverrides = Pick<
  ApiRuntimeOptions,
  'readerOverrides' | 'allowHttpWebhookLocalhost'
>;

export async function startApiProcess(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: StartApiProcessOverrides = {},
): Promise<RunningApiApp> {
  const config = parseApiConfig(env);
  const logger = createLogger('api', {
    minLevel: config.NODE_ENV === 'test' ? 'error' : 'info',
  });
  const { REGISTRY_OVERRIDE_PATH: overridePath, REDIS_TLS_CA_CERT: caCertPem } = config;
  const registry = new RegistryProvider({
    ...(overridePath !== undefined && { overridePath }),
    nodeEnv: config.NODE_ENV,
    enabledNetworks: config.enabledNetworks,
    testnetOnly: config.testnetOnly,
  });

  const dataSource = createAppDataSource(config.DATABASE_URL);
  await dataSource.initialize();
  const openRedis = (): Redis =>
    createIdleRetiringRedisClient(config.REDIS_URL, { ...(caCertPem !== undefined && { caCertPem }) });
  const redis = openRedis();
  const subscriberRedis = openRedis();

  const runtime = new ApiRuntimeService({
    config,
    dataSource,
    redis,
    subscriberRedis,
    registry,
    ...overrides,
  });
  const app = await createApiNestApp(runtime);
  await app.listen(config.PORT, '0.0.0.0');
  const { port } = app.getHttpServer().address() as AddressInfo;
  logger.info('api_started', {
    port,
    enabled_networks: config.enabledNetworks,
    image_digest: config.IMAGE_DIGEST,
  });

  let isStopped = false;
  const shutdown = async (): Promise<void> => {
    if (isStopped) return;
    isStopped = true;
    logger.info('api_stopping');
    await runtime.closeQueues();
    await app.close();
    await Promise.allSettled([subscriberRedis.quit(), redis.quit(), dataSource.destroy()]);
  };

  return { app, config, dataSource, redis, subscriberRedis, registry, runtime, port, shutdown };
}
