import {
  RpcProviderPool,
  resolveRpcConfigForNetworks,
  validateRpcConfigForEnabledNetworks,
  type RpcConfigFile,
} from '@app/chain';
import { parseSweeperConfig, type SweeperConfig } from '@app/domain';
import { stopAll, type ModuleContext, type ProcessModule } from '@app/process-host';
import { createSweeperSigningService, type SigningService } from '@app/signing';
import type { Network } from '@zkpay/registry';
import { createNetworkSweeper } from './create-sweeper.js';
import type { DualSourcePriceReader } from './economics.js';
import type { NetworkSweeper } from './network-sweeper.js';
import { SweepStore } from './sweep-store.js';

export interface SweeperModuleOverrides {
  readonly rpcConfig?: RpcConfigFile;
  readonly signing?: SigningService;
  readonly prices?: DualSourcePriceReader;
}

export class SweeperModule implements ProcessModule {
  readonly role = 'sweeper';
  private readonly config: SweeperConfig;
  private readonly rpcConfig: RpcConfigFile;
  private readonly sweepers = new Map<string, NetworkSweeper>();

  constructor(
    private readonly env: Readonly<Record<string, string | undefined>>,
    private readonly overrides: SweeperModuleOverrides = {},
  ) {
    this.config = parseSweeperConfig(env);
    this.rpcConfig = overrides.rpcConfig ??
      resolveRpcConfigForNetworks(this.config) ?? { networks: {} };
    validateRpcConfigForEnabledNetworks(this.rpcConfig, this.config.enabledNetworks);
  }

  start(context: ModuleContext): Promise<void> {
    return new Promise((resolve) => {
      this.startNetworks(context);
      resolve();
    });
  }

  /** Payments of a network that nobody sweeps would wait without anyone noticing. */
  isReady(): boolean {
    return this.config.enabledNetworks.every((network) => this.sweepers.has(network));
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
    const { config, env, overrides } = this;
    const registry = context.registry.client;
    const networks = config.enabledNetworks.flatMap((id) => registry.getNetwork(id) ?? []);
    networks.forEach((network) => {
      this.assertCostsAreLimited(network);
    });
    const signing =
      overrides.signing ??
      createSweeperSigningService({
        config,
        env,
        registry,
        readSpentToday: (network, wallet) =>
          new SweepStore(context.dataSource, network, context.logger).readSpentToday(wallet),
      });
    for (const network of networks) {
      if (signing.hasFamilyKey(network.family)) this.startNetwork(network, context, signing);
      else context.logger.error('sweeper_without_key', { network: network.caip2 });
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
    { caip2: network }: Network,
    { dataSource, redis, registry, instanceId, logger }: ModuleContext,
    signing: SigningService,
  ): void {
    const sweeper = createNetworkSweeper({
      network,
      leaseHolder: instanceId,
      dataSource,
      redis,
      registry: registry.client,
      pool: new RpcProviderPool({ network, providers: this.rpcConfig.networks[network] ?? [] }),
      signing,
      margin: this.config.SWEEPER_MARGIN,
      pollMs: this.config.SWEEPER_POLL_MS,
      prices: this.overrides.prices,
      logger,
    });
    this.sweepers.set(network, sweeper);
    sweeper.start();
  }
}
