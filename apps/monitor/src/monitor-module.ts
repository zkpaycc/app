import {
  RpcProviderPool,
  createPoolReaderForFamily,
  resolveRpcConfigForNetworks,
  validateRpcConfigForEnabledNetworks,
  type RpcConfigFile,
} from '@app/chain';
import { getFamilySpec, parseMonitorConfig, type MonitorConfig } from '@app/domain';
import { stopAll, type ModuleContext, type ProcessModule } from '@app/process-host';
import { ChainWatchRunner } from './chain-watch.js';
import type { FamilyAdapter } from './families/adapter.js';
import { createMonitorAdapter } from './families/index.js';
import { seedWatchIdsFromFile } from './selfhost.js';
import { WatchSetManager } from './store.js';
import { BlockFollowerWorker } from './worker.js';

const FINAL_HEAD_POLL_INTERVAL_MS = 15_000;
const CHECKPOINT_INTERVAL_BLOCKS = 25;

export interface MonitorModuleOverrides {
  readonly rpcConfig?: RpcConfigFile;
  readonly adapterOverrides?: Readonly<Record<string, FamilyAdapter>>;
  readonly pollIntervalMs?: number;
  readonly startBlockNumber?: bigint;
  readonly checkpointIntervalBlocks?: number;
  readonly disableChainWatch?: boolean;
}

export class MonitorModule implements ProcessModule {
  readonly role = 'monitor';
  readonly workers = new Map<string, BlockFollowerWorker>();
  readonly watchManagers = new Map<string, WatchSetManager>();
  private readonly config: MonitorConfig;
  private readonly pools: ReadonlyMap<string, RpcProviderPool>;
  private chainWatch: ChainWatchRunner | undefined;

  constructor(
    env: Readonly<Record<string, string | undefined>>,
    private readonly overrides: MonitorModuleOverrides = {},
  ) {
    this.config = parseMonitorConfig(env);
    const rpcConfig = overrides.rpcConfig ?? loadRpcConfig(this.config);
    if (this.config.enabledNetworks.length > 0 && overrides.adapterOverrides === undefined) {
      assertRpcConfigured(rpcConfig, this.config.enabledNetworks);
    }
    this.pools = createProviderPools(rpcConfig, this.config.enabledNetworks);
  }

  async start(context: ModuleContext): Promise<void> {
    await this.seedWatchIds(context);
    for (const network of this.config.enabledNetworks) {
      await this.startNetwork(network, context);
    }
    this.startChainWatch(context);
    context.logger.info('monitor_started', { networks: [...this.workers.keys()] });
  }

  isReady(): boolean {
    return true;
  }

  async stop(): Promise<void> {
    this.chainWatch?.stop();
    await stopAll([
      ...[...this.workers].map(([network, worker]) => ({
        name: `${network} follower`,
        stop: () => worker.stop(),
      })),
      ...[...this.watchManagers].map(([key, watch]) => ({
        name: `${key} watch set`,
        stop: () => watch.stopListening(),
      })),
    ]);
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

  private async startNetwork(network: string, context: ModuleContext): Promise<void> {
    const family = context.registry.client.getNetwork(network)?.family;
    if (family === undefined) return;

    const watch = await this.getOrCreateWatchManager(family, network, context);
    const adapter =
      this.overrides.adapterOverrides?.[network] ?? this.createAdapter(family, network, context);
    if (adapter === undefined) return;

    const { checkpointIntervalBlocks, pollIntervalMs, startBlockNumber } = this.overrides;
    const worker = new BlockFollowerWorker({
      adapter,
      dataSource: context.dataSource,
      redis: context.redis,
      watch,
      registry: context.registry.client,
      holderId: context.instanceId,
      finalHeadPollIntervalMs: FINAL_HEAD_POLL_INTERVAL_MS,
      checkpointIntervalBlocks: checkpointIntervalBlocks ?? CHECKPOINT_INTERVAL_BLOCKS,
      ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
      ...(startBlockNumber !== undefined ? { startBlockNumber } : {}),
    });
    this.workers.set(network, worker);
    await worker.start();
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

  private async getOrCreateWatchManager(
    family: string,
    network: string,
    context: ModuleContext,
  ): Promise<WatchSetManager> {
    const sharedAcrossNetworks =
      getFamilySpec(family)?.capabilities.sharedWatchSetAcrossNetworks === true;
    const key = sharedAcrossNetworks ? family : network;
    const existing = this.watchManagers.get(key);
    if (existing !== undefined) return existing;

    const watch = new WatchSetManager({
      dataSource: context.dataSource,
      family,
      ...(sharedAcrossNetworks ? {} : { networkFilter: network }),
    });
    this.watchManagers.set(key, watch);
    await watch.reload();
    await watch.startListening(this.config.DATABASE_URL);
    return watch;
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

function loadRpcConfig(config: MonitorConfig): RpcConfigFile | undefined {
  return resolveRpcConfigForNetworks({
    ...(config.RPC_CONFIG_JSON !== undefined ? { rpcConfigJson: config.RPC_CONFIG_JSON } : {}),
    ...(config.RPC_CONFIG_PATH !== undefined ? { rpcConfigPath: config.RPC_CONFIG_PATH } : {}),
    enabledNetworks: config.enabledNetworks,
  });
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
