import {
  CHAIN_FAMILIES,
  createProviderPool,
  listConfiguredNetworks,
  listServedNetworks,
  resolveProviders,
  type NetworkProviders,
} from '@app/chain';
import { parseMonitorConfig, type MonitorConfig } from '@app/domain';
import { stopAll, type ModuleContext, type ProcessModule } from '@app/process-host';
import type { Network, RegistryClient } from '@zkpay/registry';
import { MONITOR_FAMILIES } from './adapters/registry.js';
import type { BlockAdapterFactory, BlockAdapterOptions } from './core/adapter.js';
import { ChainMonitor } from './core/chain-monitor.js';
import { watchChains } from './core/chain-watch.js';
import { storeWatchList } from './core/watch-list.js';

interface WatchedNetwork extends BlockAdapterOptions {
  readonly family: BlockAdapterFactory;
}

export class MonitorModule implements ProcessModule {
  readonly role = 'monitor';
  private readonly config: MonitorConfig;
  private readonly monitors = new Map<string, ChainMonitor>();
  private readonly stopping = new AbortController();

  constructor(env: Readonly<Record<string, string | undefined>>) {
    this.config = parseMonitorConfig(env);
  }

  async start(context: ModuleContext): Promise<void> {
    const chosen = this.chooseNetworks(context.registry.client);
    const networks = resolveProviders(this.config, chosen).map((resolved) =>
      this.openNetwork(resolved, context),
    );
    await this.storeWatchList(networks, context);
    for (const network of networks) this.startMonitor(network, context);
    const chains = networks.map((input) => ({
      network: input.network,
      facts: input.family.listFacts?.(input) ?? [],
    }));
    void watchChains(chains, context.logger, this.stopping.signal);
    context.logger.info('monitor_started', { networks: networks.map(({ network }) => network) });
  }

  /** False while a network stands still, as payments on it would wait without anyone noticing. */
  isReady(): boolean {
    return [...this.monitors.values()].every((monitor) => monitor.isMakingProgress());
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await stopAll(
      [...this.monitors].map(([network, monitor]) => ({
        name: `${network} monitor`,
        stop: () => monitor.stop(),
      })),
    );
  }

  /** Somebody who watches a list of their own ids runs nodes only for the networks of those. */
  private chooseNetworks(registry: RegistryClient): readonly Network[] {
    return this.config.WATCH_IDS_PATH === undefined
      ? listServedNetworks(registry)
      : listConfiguredNetworks(this.config, registry);
  }

  private openNetwork(
    { network, providers, confirmations }: NetworkProviders,
    { registry, logger }: ModuleContext,
  ): WatchedNetwork {
    const family = MONITOR_FAMILIES.get(network.family);
    if (family === undefined) throw new Error(`No monitor can watch ${network.caip2}`);
    const pool = createProviderPool({ network, providers, logger });
    return {
      network: network.caip2,
      family,
      pool,
      registry: registry.client,
      ...(confirmations !== undefined && { confirmations }),
    };
  }

  private async storeWatchList(
    networks: readonly WatchedNetwork[],
    { dataSource, registry, logger }: ModuleContext,
  ): Promise<void> {
    const filePath = this.config.WATCH_IDS_PATH;
    if (filePath === undefined) return;
    const readers = networks.map(
      ({ network, family, pool }) =>
        [network, CHAIN_FAMILIES.get(family.family)?.createReader(pool)] as const,
    );
    const stored = await storeWatchList({
      filePath,
      dataSource,
      registry,
      readers: new Map(readers),
    });
    logger.info('monitor_watch_list_stored', { ...stored });
  }

  private startMonitor(input: WatchedNetwork, context: ModuleContext): void {
    const monitor = new ChainMonitor({
      adapter: input.family.createAdapter(input),
      dataSource: context.dataSource,
      redis: context.redis,
      registry: context.registry.client,
      logger: context.logger,
    });
    this.monitors.set(input.network, monitor);
    monitor.start();
  }
}
