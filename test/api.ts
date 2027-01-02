import { ApiRuntimeService, createApiNestApp } from '@app/api';
import { RegistryProvider } from '@app/chain';
import { parseApiConfig } from '@app/domain';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { getSnapshot, type Snapshot } from '@zkpay/registry';
import { schemeConstants } from '@zkpay/chains/evm';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { ApiCallers, DASHBOARD_ORIGIN } from './api-callers.js';
import {
  EVM_NETWORKS,
  SOLANA_DEVNET,
  SUI_TESTNET,
  startApiNodes,
  type ApiNodes,
} from './api-nodes.js';
import { withOpenNetworks, writeRegistry } from './registry.js';
import { DATABASE_URL, REDIS_URL, openEmptyDatabase } from './stores.js';

export * from './api-callers.js';
export {
  REFUSING_WALLET,
  SEPOLIA,
  SOLANA_DEVNET,
  SUI_TESTNET,
  TOKEN_CONTRACT,
  UNREADABLE_WALLET,
} from './api-nodes.js';

const NETWORKS = [...EVM_NETWORKS, SOLANA_DEVNET, SUI_TESTNET];

export interface TestApi extends ApiCallers {
  readonly app: NestExpressApplication;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly runtime: ApiRuntimeService;
  readonly nodes: ApiNodes;
  clearRateLimits(): Promise<void>;
  close(): Promise<void>;
}

export async function startApi(
  env: Readonly<Record<string, string>> = {},
  snapshot: Snapshot = openRegistry(),
): Promise<TestApi> {
  await using starting = new AsyncDisposableStack();
  const overridePath = await writeRegistry(starting, snapshot);
  const dataSource = starting.adopt(await openEmptyDatabase(env['DATABASE_URL']), (opened) =>
    opened.destroy(),
  );
  const redis = starting.adopt(new Redis(REDIS_URL, { maxRetriesPerRequest: 1 }), (client) => {
    client.disconnect();
  });
  await redis.flushdb();
  const nodes = starting.adopt(await startApiNodes(), (started) => {
    started.close();
  });

  const config = parseApiConfig({
    NODE_ENV: 'test',
    PORT: '0',
    DATABASE_URL,
    REDIS_URL,
    JWT_SECRET: 'a-secret-of-at-least-32-characters-for-tests',
    IP_HASH_PEPPER: 'b'.repeat(64),
    CORS_ORIGINS: DASHBOARD_ORIGIN,
    ALLOW_LOCAL_WEBHOOKS: 'true',
    REGISTRY_OVERRIDE_PATH: overridePath,
    RPC_CONFIG_JSON: nodes.rpcConfig,
    ...env,
  });
  const registry = new RegistryProvider({ overridePath });
  const runtime = new ApiRuntimeService({ config, dataSource, redis, registry });

  const app = starting.adopt(await createApiNestApp(runtime), (created) => created.close());
  await app.listen(0, '127.0.0.1');

  const running = starting.move();
  return Object.assign(new ApiCallers(app.getHttpServer()), {
    app,
    dataSource,
    redis,
    runtime,
    nodes,
    clearRateLimits: async () => {
      const keys = await redis.keys('rl:*');
      if (keys.length > 0) await redis.del(...keys);
    },
    close: () => running.disposeAsync(),
  });
}

export function openRegistry(networks: readonly string[] = NETWORKS): Snapshot {
  const { factory } = schemeConstants();
  const snapshot = withOpenNetworks(getSnapshot(), networks);
  return {
    ...snapshot,
    schemeDeployments: snapshot.schemeDeployments.map((deployment) =>
      EVM_NETWORKS.includes(deployment.caip2)
        ? {
            ...deployment,
            anchor: factory,
            treasury: '0x000000000000000000000000000000000000dEaD',
            deployBlock: 1,
            deployTx: `0x${'11'.repeat(32)}`,
          }
        : deployment,
    ),
    assets: snapshot.assets.map((asset) => ({ ...asset, sweepThreshold: '100000' })),
  };
}
