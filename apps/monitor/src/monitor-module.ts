import {
  CHAIN_FAMILIES,
  createProviderPool,
  resolveProviders,
  type NetworkProviders,
} from '@app/chain';
import { parseMonitorConfig, type MonitorConfig } from '@app/domain';
import { stopAll, type ModuleContext, type ProcessModule } from '@app/process-host';
import { ChainMonitor } from './chain-monitor.js';
import { watchChains } from './chain-watch.js';
import type { MonitorFamilyInput } from './families/adapter.js';
import { MONITOR_FAMILIES, type MonitorFamilyFactory } from './families/index.js';
import { storeWatchList } from './watch-list.js';

interface EnabledNetwork extends MonitorFamilyInput {
  readonly family: MonitorFamilyFactory;
}

export class MonitorModule implements ProcessModule {
  readonly role = 'monitor';
  private readonly config: MonitorConfig;
  private readonly providers: NetworkProviders;
  private readonly monitors = new Map<string, ChainMonitor>();
  private readonly stopping = new AbortController();

  constructor(env: Readonly<Record<string, string | undefined>>) {
    this.config = parseMonitorConfig(env);
    this.providers = resolveProviders(this.config);
  }

  async start(context: ModuleContext): Promise<void> {
    const networks = this.config.enabledNetworks.map((id) => this.openNetwork(id, context));
    await this.storeWatchList(networks, context);
    for (const network of networks) this.startMonitor(network, context);
    const chains = networks.map((input) => ({
      network: input.network,
      facts: input.family.listFacts?.(input) ?? [],
    }));
    void watchChains(chains, context.logger, this.stopping.signal);
    context.logger.info('monitor_started', { networks: this.config.enabledNetworks });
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

  private openNetwork(id: string, { registry, logger }: ModuleContext): EnabledNetwork {
    const network = registry.client.getNetwork(id);
    const family = MONITOR_FAMILIES.get(network?.family ?? '');
    const providers = this.providers.get(id);
    if (network === undefined || family === undefined || providers === undefined) {
      throw new Error(`No monitor can watch ${id}`);
    }
    const pool = createProviderPool({ network, providers, logger });
    return { network: id, family, pool, registry: registry.client };
  }

  private async storeWatchList(
    networks: readonly EnabledNetwork[],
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

  private startMonitor(input: EnabledNetwork, context: ModuleContext): void {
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
