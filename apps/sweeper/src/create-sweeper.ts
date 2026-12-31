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

export interface CreateSweepEngineOptions {
  readonly network: string;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryClient;
  readonly pool: RpcProviderPool;
  readonly signing: SigningService;
  readonly margin: number;
  readonly batchSize?: number | undefined;
  readonly raiseFeeAfterMs?: number | undefined;
  readonly staleBumpAfterMs?: number | undefined;
  readonly cancelAfterMs?: number | undefined;
  readonly inFlightPollMs?: number | undefined;
  readonly watchTimeoutMs?: number | undefined;
  readonly prices?: DualSourcePriceReader | undefined;
  readonly logger: StructuredLogger;
}

export interface CreateSweeperOptions extends CreateSweepEngineOptions {
  readonly leaseHolder: string;
  readonly pollMs: number;
  readonly maxBatchAttempts?: number | undefined;
  readonly batchRetryDelayMs?: number | undefined;
}

export function createNetworkSweeper(options: CreateSweeperOptions): NetworkSweeper {
  const { network, redis, leaseHolder, logger } = options;
  return new NetworkSweeper({
    network,
    redis,
    lease: new SweepLease(redis, network, leaseHolder),
    engine: createSweepEngine(options),
    pollMs: options.pollMs,
    maxBatchAttempts: options.maxBatchAttempts,
    batchRetryDelayMs: options.batchRetryDelayMs,
    logger,
  });
}

export function createSweepEngine(options: CreateSweepEngineOptions): SweepEngine {
  const { network, dataSource, redis, registry, pool, signing, margin, prices, logger } = options;
  const family = SWEEPER_FAMILIES.get(registry.getNetwork(network)?.family ?? '');
  if (family === undefined) throw new Error(`No sweeper is known for ${network}`);

  return new SweepEngine({
    network,
    adapter: family.createAdapter({ network, pool, registry, signing, logger }),
    store: new SweepStore(dataSource, network, logger),
    economics: new SweepEconomics({ network, registry, redis, margin, prices, logger }),
    anchors: deployedAnchors(registry, network),
    logger,
    batchSize: options.batchSize,
    raiseFeeAfterMs: options.raiseFeeAfterMs,
    staleBumpAfterMs: options.staleBumpAfterMs,
    cancelAfterMs: options.cancelAfterMs,
    inFlightPollMs: options.inFlightPollMs,
    watchTimeoutMs: options.watchTimeoutMs,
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
