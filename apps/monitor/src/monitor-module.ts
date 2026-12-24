import {
  RpcProviderPool,
  createPoolReaderForFamily,
  resolveRpcConfigForNetworks,
  validateRpcConfigForEnabledNetworks,
  type RpcConfigFile,
} from '@app/chain';
import { parseMonitorConfig, type MonitorConfig } from '@app/domain';
import { stopAll, type ModuleContext, type ProcessModule } from '@app/process-host';
import { ChainMonitor } from './chain-monitor.js';
import { ChainWatchRunner } from './chain-watch.js';
import type { FamilyAdapter } from './families/adapter.js';
import { createMonitorAdapter } from './families/index.js';
import { seedWatchIdsFromFile } from './selfhost.js';

export interface MonitorModuleOverrides {
  readonly rpcConfig?: RpcConfigFile;
  readonly adapterOverrides?: Readonly<Record<string, FamilyAdapter>>;
  readonly pollIntervalMs?: number;
  readonly disableChainWatch?: boolean;
}

export class MonitorModule implements ProcessModule {
  readonly role = 'monitor';
  readonly monitors = new Map<string, ChainMonitor>();
  private readonly config: MonitorConfig;
  private readonly pools: ReadonlyMap<string, RpcProviderPool>;
  private chainWatch: ChainWatchRunner | undefined;

  constructor(
    env: Readonly<Record<string, string | undefined>>,
    private readonly overrides: MonitorModuleOverrides = {},
  ) {
    this.config = parseMonitorConfig(env);
    const rpcConfig = overrides.rpcConfig ?? resolveRpcConfigForNetworks(this.config);
    if (this.config.enabledNetworks.length > 0 && overrides.adapterOverrides === undefined) {
      assertRpcConfigured(rpcConfig, this.config.enabledNetworks);
    }
    this.pools = createProviderPools(rpcConfig, this.config.enabledNetworks);
  }

  async start(context: ModuleContext): Promise<void> {
    await this.seedWatchIds(context);
    for (const network of this.config.enabledNetworks) this.startNetwork(network, context);
    this.startChainWatch(context);
    context.logger.info('monitor_started', { networks: [...this.monitors.keys()] });
  }

  isReady(): boolean {
    return true;
  }

  async stop(): Promise<void> {
    this.chainWatch?.stop();
    await stopAll(
      [...this.monitors].map(([network, monitor]) => ({
        name: `${network} monitor`,
        stop: () => monitor.stop(),
      })),
    );
  }

  private async seedWatchIds(context: ModuleContext): Promise<void> {
    if (this.config.WATCH_IDS_PATH === undefined) return;
    const seeded = await seedWatchIdsFromFile({
      filePath: this.config.WATCH_IDS_PATH,
      dataSource: context.dataSource,
      registry: context.registry,
      readers: this.createReaders(context),
    });
    context.logger.info('monitor_watch_ids_seeded', {
      loaded: seeded.loaded,
      inserted: seeded.inserted,
      skipped: seeded.skipped,
    });
  }

  private createReaders(context: ModuleContext): ReadonlyMap<string, unknown> {
    const readers = new Map<string, unknown>();
    for (const [network, pool] of this.pools) {
      const family = context.registry.client.getNetwork(network)?.family;
      const reader = family !== undefined ? createPoolReaderForFamily(family, pool) : undefined;
      if (reader !== undefined) readers.set(network, reader);
    }
    return readers;
  }

  private startNetwork(network: string, context: ModuleContext): void {
    const family = context.registry.client.getNetwork(network)?.family;
    if (family === undefined) return;
    const { adapterOverrides, pollIntervalMs } = this.overrides;
    const adapter = adapterOverrides?.[network] ?? this.createAdapter(family, network, context);
    if (adapter === undefined) return;

    const monitor = new ChainMonitor({
      adapter,
      dataSource: context.dataSource,
      redis: context.redis,
      registry: context.registry.client,
      logger: context.logger,
      ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
    });
    this.monitors.set(network, monitor);
    monitor.start();
  }

  private createAdapter(
    family: string,
    network: string,
    context: ModuleContext,
  ): FamilyAdapter | undefined {
    const pool = this.pools.get(network);
    if (pool === undefined) return undefined;
    return createMonitorAdapter(family, {
      network,
      pool,
      providers: pool.providers,
      registry: context.registry.client,
    });
  }

  private startChainWatch(context: ModuleContext): void {
    if (this.overrides.disableChainWatch === true) return;
    const targets = [...this.pools].flatMap(([network, pool]) => {
      const family = context.registry.client.getNetwork(network)?.family;
      const usesRealAdapter = this.overrides.adapterOverrides?.[network] === undefined;
      return family !== undefined && usesRealAdapter ? [{ network, family, pool }] : [];
    });
    this.chainWatch = new ChainWatchRunner({
      targets,
      registry: context.registry.client,
      logger: context.logger.child({ component: 'chain-watch' }),
    });
    this.chainWatch.start();
  }
}

function assertRpcConfigured(
  rpcConfig: RpcConfigFile | undefined,
  enabledNetworks: readonly string[],
): void {
  if (rpcConfig === undefined) {
    throw new Error(
      `Monitor boot error: RPC_CONFIG_JSON or RPC_CONFIG_PATH is required when ENABLED_NETWORKS is set (${enabledNetworks.join(', ')})`,
    );
  }
  validateRpcConfigForEnabledNetworks(rpcConfig, enabledNetworks);
}

function createProviderPools(
  rpcConfig: RpcConfigFile | undefined,
  enabledNetworks: readonly string[],
): ReadonlyMap<string, RpcProviderPool> {
  const pools = new Map<string, RpcProviderPool>();
  for (const network of enabledNetworks) {
    const providers = rpcConfig?.networks[network];
    if (providers === undefined || providers.length === 0) continue;
    pools.set(network, new RpcProviderPool({ network, providers }));
  }
  return pools;
}
