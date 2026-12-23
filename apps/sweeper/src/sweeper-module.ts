import {
  RpcProviderPool,
  resolveRpcConfigForNetworks,
  validateRpcConfigForEnabledNetworks,
  type ProviderEntry,
  type RpcConfigFile,
} from '@app/chain';
import { ZKPAY_QUEUES, parseBullMqConnection, type PrefundJobData } from '@app/db';
import { parseSweeperConfig, type SweeperConfig } from '@app/domain';
import { stopAll, type ModuleContext, type ProcessModule } from '@app/process-host';
import { createSweeperSigningServiceFromEnv, type SigningService } from '@app/signing';
import { Worker } from 'bullmq';
import type { DualSourcePriceReader } from './economics.js';
import type { FamilySweepExecutor } from './executors/contract.js';
import type { EvmSweeperNetworkConfig } from './executors/evm.js';
import { SolanaSweepExecutor, type SolanaPrefundExecutor } from './executors/solana-and-sui.js';
import { createSweepExecutor } from './families/index.js';
import { SweeperNetworkWorker } from './worker.js';

const PREFUND_CONCURRENCY = 4;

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
  private readonly prefundExecutors = new Map<string, SolanaPrefundExecutor>();
  private prefundWorker: Worker<PrefundJobData> | undefined;

  constructor(
    private readonly env: Readonly<Record<string, string | undefined>>,
    private readonly overrides: SweeperModuleOverrides = {},
  ) {
    this.config = parseSweeperConfig(env);
    this.rpcConfig = overrides.rpcConfig ?? loadRpcConfig(this.config);
    if (this.config.enabledNetworks.length > 0 && this.rpcConfig !== undefined) {
      validateRpcConfigForEnabledNetworks(this.rpcConfig, this.config.enabledNetworks);
    }
  }

  async start(context: ModuleContext): Promise<void> {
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
      await this.startNetwork(network, providers, context, signingService);
    }
    if (this.prefundExecutors.size > 0) {
      await this.startPrefundWorker();
    }
    context.logger.info('sweeper_started', {
      networks: [...this.workers.keys()],
      signer_backend: this.config.SIGNER_BACKEND,
    });
  }

  isReady(): boolean {
    return this.prefundWorker?.isRunning() ?? true;
  }

  async stop(): Promise<void> {
    await stopAll([
      { name: 'prefund worker', stop: () => this.prefundWorker?.close() ?? Promise.resolve() },
      ...[...this.workers].map(([network, worker]) => ({
        name: `${network} worker`,
        stop: () => worker.stop(),
      })),
    ]);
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

  private async startNetwork(
    network: string,
    providers: readonly ProviderEntry[],
    context: ModuleContext,
    signingService: SigningService,
  ): Promise<void> {
    const { dataSource, redis } = context;
    const registry = context.registry.client;
    const registryNetwork = registry.getNetwork(network);
    if (registryNetwork === undefined) return;

    const { priceReader, evmNetworkConfigs } = this.overrides;
    const shared = {
      network,
      dataSource,
      redis,
      redisUrl: this.config.REDIS_URL,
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
    if (executor instanceof SolanaSweepExecutor) {
      this.prefundExecutors.set(network, executor.prefund);
    }

    const worker = new SweeperNetworkWorker({
      ...shared,
      holderId: context.instanceId,
      pollIntervalMs: this.config.SWEEPER_POLL_MS,
      ...(executor !== undefined ? { executor } : {}),
    });
    this.workers.set(network, worker);
    await worker.start();
  }

  /** One queue serves every Solana network; each job names the network it belongs to. */
  private async startPrefundWorker(): Promise<void> {
    this.prefundWorker = new Worker<PrefundJobData>(
      ZKPAY_QUEUES.prefunds,
      async (job) => {
        await this.prefundExecutors.get(job.data.network)?.processPrefundJob(job.data);
      },
      {
        connection: parseBullMqConnection(this.config.REDIS_URL, {
          ...(this.config.REDIS_TLS_CA_CERT !== undefined
            ? { caCertPem: this.config.REDIS_TLS_CA_CERT }
            : {}),
        }),
        concurrency: PREFUND_CONCURRENCY,
      },
    );
    await this.prefundWorker.waitUntilReady();
  }
}

function loadRpcConfig(config: SweeperConfig): RpcConfigFile | undefined {
  return resolveRpcConfigForNetworks({
    ...(config.RPC_CONFIG_JSON !== undefined ? { rpcConfigJson: config.RPC_CONFIG_JSON } : {}),
    ...(config.RPC_CONFIG_PATH !== undefined ? { rpcConfigPath: config.RPC_CONFIG_PATH } : {}),
    enabledNetworks: config.enabledNetworks,
  });
}
