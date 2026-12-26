import type { RpcProviderPool } from '@app/chain';
import { getFamilySpecForNetwork, type StructuredLogger } from '@app/domain';
import type { SigningService } from '@app/signing';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { SweepEconomics, type DualSourcePriceReader } from './economics.js';
import { SWEEPER_FAMILIES } from './families/index.js';
import { NetworkSweeper } from './network-sweeper.js';
import { SweepLease } from './sweep-lease.js';
import { SweepStore } from './sweep-store.js';

export interface CreateSweeperOptions {
  readonly network: string;
  readonly leaseHolder: string;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryClient;
  readonly pool: RpcProviderPool;
  readonly signing: SigningService;
  readonly margin: number;
  readonly pollMs: number;
  readonly prices?: DualSourcePriceReader | undefined;
  readonly logger: StructuredLogger;
}

export function createNetworkSweeper(options: CreateSweeperOptions): NetworkSweeper {
  const { network, leaseHolder, dataSource, redis, registry, pool, signing, logger } = options;
  const { margin, pollMs, prices } = options;
  const family = SWEEPER_FAMILIES.get(registry.getNetwork(network)?.family ?? '');
  if (family === undefined) throw new Error(`No sweeper is known for ${network}`);
  const anchors = deployedAnchors(registry, network);
  if (anchors.length === 0) throw new Error(`No contract is deployed on ${network}`);
  const store = new SweepStore(dataSource, network, logger);
  const economics = new SweepEconomics({ network, registry, redis, margin, prices, logger });
  return new NetworkSweeper({
    network,
    store,
    economics,
    lease: new SweepLease(redis, network, leaseHolder),
    executor: family.createExecutor({ network, pool, registry, signing, store, economics, logger }),
    anchors,
    pollMs,
    logger,
  });
}

export function deployedAnchors(registry: RegistryClient, network: string): Buffer[] {
  const adapter = getFamilySpecForNetwork(network)?.sdkAdapter;
  if (adapter === undefined) return [];
  return registry
    .getSnapshot()
    .schemeDeployments.filter(({ caip2, status }) => caip2 === network && status !== 'planned')
    .map(({ anchor }) => Buffer.from(adapter.parseAddress(anchor)));
}
