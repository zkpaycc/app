import { RegistryProvider } from '@app/chain';
import { DATABASE_LIMITS, createAppDataSource, createRedisClient } from '@app/db';
import type { WorkerConfig } from '@app/domain';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';

export interface ProcessResources {
  readonly registry: RegistryProvider;
  readonly dataSource: DataSource;
  readonly redis: Redis;
}

export async function openProcessResources(config: WorkerConfig): Promise<ProcessResources> {
  const registry = new RegistryProvider({
    overridePath: config.REGISTRY_OVERRIDE_PATH,
    enabledNetworks: config.enabledNetworks,
    testnetOnly: config.testnetOnly,
  });

  const dataSource = createAppDataSource(config.DATABASE_URL, DATABASE_LIMITS.worker);
  await dataSource.initialize();

  const redis = createRedisClient(config.REDIS_URL, { caCertPem: config.REDIS_TLS_CA_CERT });

  return { registry, dataSource, redis };
}
