import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiRuntimeService, createApiNestApp } from '@app/api';
import { RegistryProvider } from '@app/chain';
import { parseApiConfig } from '@app/domain';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { getSnapshot, type Snapshot } from '@zkpay/registry';
import { schemeConstants } from '@zkpay/sdk/evm';
import { anchorFromRegistry } from '@zkpay/sdk/mint';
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
import { DATABASE_URL, REDIS_URL, openEmptyDatabase } from './stores.js';
import { openTemporaryFolder } from './temporary-folder.js';

export * from './api-callers.js';
export { REFUSING_WALLET, SEPOLIA, SOLANA_DEVNET, SUI_TESTNET, UNREADABLE_WALLET } from './api-nodes.js';

const NETWORKS = [...EVM_NETWORKS, SOLANA_DEVNET, SUI_TESTNET];

export interface TestApi extends ApiCallers {
  readonly app: NestExpressApplication;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly runtime: ApiRuntimeService;
  readonly nodes: ApiNodes;
  close(): Promise<void>;
}

export async function startApi(
  env: Readonly<Record<string, string>> = {},
  snapshot: Snapshot = openRegistry(),
): Promise<TestApi> {
  await using starting = new AsyncDisposableStack();
  const registryPath = join(await openTemporaryFolder(starting), 'registry.json');
  await writeFile(registryPath, JSON.stringify(snapshot));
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
    ENABLED_NETWORKS: NETWORKS.join(','),
    CORS_ORIGINS: DASHBOARD_ORIGIN,
    ALLOW_LOCAL_WEBHOOKS: 'true',
    REGISTRY_OVERRIDE_PATH: registryPath,
    RPC_CONFIG_JSON: nodes.rpcConfig,
    ...env,
  });
  const registry = new RegistryProvider({
    overridePath: registryPath,
    enabledNetworks: config.enabledNetworks,
  });
  const runtime = new ApiRuntimeService({ config, dataSource, redis, registry });
  trustAnchor(runtime, 'solana', SOLANA_DEVNET);
  trustAnchor(runtime, 'sui', SUI_TESTNET);

  const app = starting.adopt(await createApiNestApp(runtime), (created) => created.close());
  await app.listen(0, '127.0.0.1');

  const running = starting.move();
  return Object.assign(new ApiCallers(app.getHttpServer()), {
    app,
    dataSource,
    redis,
    runtime,
    nodes,
    close: () => running.disposeAsync(),
  });
}

export function openRegistry(): Snapshot {
  const { factory } = schemeConstants();
  const snapshot = getSnapshot();
  return {
    ...snapshot,
    schemeDeployments: snapshot.schemeDeployments.map((deployment) =>
      EVM_NETWORKS.includes(deployment.caip2)
        ? {
            ...deployment,
            status: 'active',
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

/** The SDK tests the on-chain contract check. Doing it here would need the whole deployed program. */
function trustAnchor(runtime: ApiRuntimeService, family: string, network: string): void {
  const anchor = anchorFromRegistry(runtime.registry.client.getSnapshot(), family, 1, network);
  const anchorHex = Buffer.from(anchor.anchor).toString('hex');
  runtime.verifiedAnchorCache.set(`${network}\0${family}/1\0${anchorHex}`, anchor);
}
