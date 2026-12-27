import type { RpcProviderPool } from '@app/chain';
import { getFamilySpecForNetwork, type StructuredLogger } from '@app/domain';
import type { SigningService } from '@app/signing';
import { isDeployed, type RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { SWEEPER_FAMILIES } from './adapters/registry.js';
import { SweepEconomics, type DualSourcePriceReader } from './core/economics.js';
import { SweepEngine } from './core/sweep-engine.js';
import { NetworkSweeper } from './core/sweep-flow.js';
import { SweepLease } from './core/sweep-lease.js';
import { SweepStore } from './core/sweep-store.js';

export interface CreateSweeperOptions {
  readonly network: string;
  readonly leaseHolder: string;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryClient;
  readonly pool: RpcProviderPool;
  readonly signing: SigningService;
  readonly confirmations?: number | undefined;
  readonly margin: number;
  readonly pollMs: number;
  readonly batchSize?: number | undefined;
  readonly maxBatchAttempts?: number | undefined;
  readonly batchRetryDelayMs?: number | undefined;
  readonly raiseFeeAfterMs?: number | undefined;
  readonly staleBumpAfterMs?: number | undefined;
  readonly cancelAfterMs?: number | undefined;
  readonly inFlightPollMs?: number | undefined;
  readonly prices?: DualSourcePriceReader | undefined;
  readonly logger: StructuredLogger;
}

export function createNetworkSweeper(options: CreateSweeperOptions): NetworkSweeper {
  const { network, leaseHolder, dataSource, redis, registry, pool, signing, logger } = options;
  const { margin, pollMs, prices } = options;
  const family = SWEEPER_FAMILIES.get(registry.getNetwork(network)?.family ?? '');
  if (family === undefined) throw new Error(`No sweeper is known for ${network}`);

  const store = new SweepStore(dataSource, network, logger);
  const economics = new SweepEconomics({ network, registry, redis, margin, prices, logger });
  const anchors = deployedAnchors(registry, network);
  const adapter = family.createAdapter({
    network,
    pool,
    registry,
    signing,
    confirmations: options.confirmations,
    logger,
  });
  const engine = new SweepEngine({
    network,
    adapter,
    store,
    economics,
    anchors,
    logger,
    batchSize: options.batchSize,
    raiseFeeAfterMs: options.raiseFeeAfterMs,
    staleBumpAfterMs: options.staleBumpAfterMs,
    cancelAfterMs: options.cancelAfterMs,
    inFlightPollMs: options.inFlightPollMs,
  });

  return new NetworkSweeper({
    network,
    redis,
    store,
    economics,
    lease: new SweepLease(redis, network, leaseHolder),
    engine,
    anchors,
    pollMs,
    maxBatchAttempts: options.maxBatchAttempts,
    batchRetryDelayMs: options.batchRetryDelayMs,
    logger,
  });
}

export function deployedAnchors(registry: RegistryClient, network: string): Buffer[] {
  const adapter = getFamilySpecForNetwork(network)?.sdkAdapter;
  if (adapter === undefined) return [];
  return registry
    .getSnapshot()
    .schemeDeployments.filter(
      (deployment) => deployment.caip2 === network && isDeployed(deployment),
    )
    .map(({ anchor }) => Buffer.from(adapter.parseAddress(anchor)));
}
