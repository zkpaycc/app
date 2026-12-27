import {
  createProviderPool,
  listServedNetworks,
  resolveProviders,
  type NetworkProviders,
} from '@app/chain';
import { parseSweeperConfig, type SweeperConfig } from '@app/domain';
import { stopAll, type ModuleContext, type ProcessModule } from '@app/process-host';
import { createSweeperSigningService, type SigningService } from '@app/signing';
import type { Network } from '@zkpay/registry';
import type { DualSourcePriceReader } from './core/economics.js';
import type { NetworkSweeper } from './core/sweep-flow.js';
import { readSpentToday } from './core/sweep-store.js';
import { createNetworkSweeper } from './create-sweeper.js';

export interface SweeperModuleOverrides {
  readonly prices?: DualSourcePriceReader;
}

export class SweeperModule implements ProcessModule {
  readonly role = 'sweeper';
  private readonly config: SweeperConfig;
  private networks: readonly NetworkProviders[] | undefined;
  private readonly sweepers = new Map<string, NetworkSweeper>();

  constructor(
    private readonly env: Readonly<Record<string, string | undefined>>,
    private readonly overrides: SweeperModuleOverrides = {},
  ) {
    this.config = parseSweeperConfig(env);
  }

  start(context: ModuleContext): Promise<void> {
    return new Promise((resolve) => {
      this.startNetworks(context);
      resolve();
    });
  }

  /** Payments of a network that nobody sweeps would wait without anyone noticing. */
  isReady(): boolean {
    return this.networks?.every(({ network }) => this.sweepers.has(network.caip2)) ?? false;
  }

  async stop(): Promise<void> {
    await stopAll(
      [...this.sweepers].map(([network, sweeper]) => ({
        name: `${network} sweeper`,
        stop: () => sweeper.stop(),
      })),
    );
  }

  private startNetworks(context: ModuleContext): void {
    const { config, env } = this;
    const registry = context.registry.client;
    const networks = resolveProviders(config, listServedNetworks(registry));
    for (const { network } of networks) this.assertCostsAreLimited(network);
    const signing = createSweeperSigningService({
      config,
      env,
      registry,
      readSpentToday: (network, wallet) => readSpentToday(context.dataSource, network, wallet),
    });
    this.networks = networks;
    for (const resolved of networks) {
      const { caip2, family } = resolved.network;
      if (signing.hasFamilyKey(family)) this.startNetwork(resolved, context, signing);
      else context.logger.error('sweeper_without_key', { network: caip2 });
    }
    context.logger.info('sweeper_started', { networks: [...this.sweepers.keys()] });
  }

  /** On a mainnet, anyone could have us spend more on gas than we earn. */
  private assertCostsAreLimited({ caip2, testnet }: Network): void {
    if (testnet) return;
    const missing = [
      ...(this.overrides.prices === undefined ? ['a source of prices'] : []),
      ...(this.config.dailyGasFeeCaps[caip2] === undefined
        ? ['a daily limit in SWEEPER_DAILY_GAS_FEE_CAPS_JSON']
        : []),
    ];
    if (missing.length > 0) throw new Error(`Sweeping ${caip2} needs ${missing.join(' and ')}`);
  }

  private startNetwork(
    { network, providers, confirmations }: NetworkProviders,
    { dataSource, redis, registry, instanceId, logger }: ModuleContext,
    signing: SigningService,
  ): void {
    const { caip2 } = network;
    const sweeper = createNetworkSweeper({
      network: caip2,
      leaseHolder: instanceId,
      dataSource,
      redis,
      registry: registry.client,
      pool: createProviderPool({ network, providers, logger }),
      signing,
      confirmations,
      margin: this.config.SWEEPER_MARGIN,
      pollMs: this.config.SWEEPER_POLL_MS,
      batchSize: this.config.SWEEPER_BATCH_SIZE,
      maxBatchAttempts: this.config.SWEEPER_BATCH_MAX_ATTEMPTS,
      prices: this.overrides.prices,
      logger,
    });
    this.sweepers.set(caip2, sweeper);
    sweeper.start();
  }
}
