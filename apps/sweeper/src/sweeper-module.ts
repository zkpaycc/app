import {
  RpcProviderPool,
  resolveRpcConfigForNetworks,
  validateRpcConfigForEnabledNetworks,
  type ProviderEntry,
  type RpcConfigFile,
} from '@app/chain';
import { parseSweeperConfig, type SweeperConfig } from '@app/domain';
import { stopAll, type ModuleContext, type ProcessModule } from '@app/process-host';
import { createSweeperSigningServiceFromEnv, type SigningService } from '@app/signing';
import type { DualSourcePriceReader } from './economics.js';
import type { FamilySweepExecutor } from './executors/contract.js';
import type { EvmSweeperNetworkConfig } from './executors/evm.js';
import { createSweepExecutor } from './families/index.js';
import { SweeperNetworkWorker } from './worker.js';

export interface SweeperModuleOverrides {
  readonly rpcConfig?: RpcConfigFile;
  readonly signingService?: SigningService;
  readonly executorOverrides?: Readonly<Record<string, FamilySweepExecutor>>;
  readonly evmNetworkConfigs?: Readonly<Record<string, EvmSweeperNetworkConfig>>;
  readonly priceReader?: DualSourcePriceReader;
}

export class SweeperModule implements ProcessModule {
  readonly role = 'sweeper';
  private readonly config: SweeperConfig;
  private readonly rpcConfig: RpcConfigFile | undefined;
  private readonly workers = new Map<string, SweeperNetworkWorker>();

  constructor(
    private readonly env: Readonly<Record<string, string | undefined>>,
    private readonly overrides: SweeperModuleOverrides = {},
  ) {
    this.config = parseSweeperConfig(env);
    this.rpcConfig = overrides.rpcConfig ?? resolveRpcConfigForNetworks(this.config);
    if (this.config.enabledNetworks.length > 0 && this.rpcConfig !== undefined) {
      validateRpcConfigForEnabledNetworks(this.rpcConfig, this.config.enabledNetworks);
    }
  }

  start(context: ModuleContext): Promise<void> {
    return new Promise((resolve) => {
      this.startNetworks(context);
      resolve();
    });
  }

  isReady(): boolean {
    return true;
  }

  async stop(): Promise<void> {
    await stopAll(
      [...this.workers].map(([network, worker]) => ({
        name: `${network} worker`,
        stop: () => worker.stop(),
      })),
    );
  }

  private startNetworks(context: ModuleContext): void {
    const signingService = this.overrides.signingService ?? this.createSigningService(context);
    if (signingService === undefined || this.rpcConfig === undefined) {
      context.logger.warn('sweeper_idle_without_signer_or_rpc', {
        signer_configured: signingService !== undefined,
        rpc_configured: this.rpcConfig !== undefined,
      });
      return;
    }

    for (const network of this.config.enabledNetworks) {
      const providers = this.rpcConfig.networks[network];
      if (providers === undefined || providers.length === 0) continue;
      this.startNetwork(network, providers, context, signingService);
    }
    context.logger.info('sweeper_started', {
      networks: [...this.workers.keys()],
      signer_backend: this.config.SIGNER_BACKEND,
    });
  }

  private createSigningService(context: ModuleContext): SigningService | undefined {
    return createSweeperSigningServiceFromEnv({
      env: this.env,
      nodeEnv: this.config.NODE_ENV,
      signerBackend: this.config.SIGNER_BACKEND,
      registry: context.registry.client,
      dailyGasFeeCaps: this.config.dailyGasFeeCaps,
      ...(this.config.signerEvacuateTo !== undefined
        ? { evacuateTo: this.config.signerEvacuateTo }
        : {}),
    });
  }

  private startNetwork(
    network: string,
    providers: readonly ProviderEntry[],
    context: ModuleContext,
    signingService: SigningService,
  ): void {
    const { dataSource, redis } = context;
    const registry = context.registry.client;
    const registryNetwork = registry.getNetwork(network);
    if (registryNetwork === undefined) return;

    const { priceReader, evmNetworkConfigs } = this.overrides;
    const shared = {
      network,
      dataSource,
      redis,
      pool: new RpcProviderPool({ network, providers }),
      registry,
      signingService,
      ...(priceReader !== undefined ? { priceReader } : {}),
    };
    const executor =
      this.overrides.executorOverrides?.[network] ??
      createSweepExecutor(registryNetwork.family, {
        ...shared,
        providers,
        margin: this.config.SWEEPER_MARGIN,
        ...(evmNetworkConfigs !== undefined ? { evmNetworkConfigs } : {}),
      });

    const worker = new SweeperNetworkWorker({
      ...shared,
      holderId: context.instanceId,
      pollIntervalMs: this.config.SWEEPER_POLL_MS,
      ...(executor !== undefined ? { executor } : {}),
    });
    this.workers.set(network, worker);
    worker.start();
  }
}
