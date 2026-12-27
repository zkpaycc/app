import {
  createProviderPool,
  createTransactionReader,
  listServedNetworks,
  resolveProviders,
  type RpcProviderPool,
  type TransactionReader,
} from '@app/chain';
import { parseRelayConfig, type RelayConfig } from '@app/domain';
import type { ModuleContext, ProcessModule } from '@app/process-host';
import type { SigningService } from '@app/signing';
import { LiveUpdates } from './core/live-updates.js';
import { Relay } from './core/relay.js';
import { createIdentityTokenSource } from './identity-token.js';
import { createRelaySigningService } from './signing-service.js';

export interface RelayModuleOverrides {
  readonly signing?: SigningService;
  readonly transactionReader?: TransactionReader;
}

export class RelayModule implements ProcessModule {
  readonly role = 'relay';
  private readonly config: RelayConfig;
  private relay: Relay | undefined;

  constructor(
    env: Readonly<Record<string, string | undefined>>,
    private readonly overrides: RelayModuleOverrides = {},
  ) {
    this.config = parseRelayConfig(env);
  }

  start(context: ModuleContext): Promise<void> {
    return new Promise((resolve) => {
      this.startRelay(context);
      resolve();
    });
  }

  /** Never without a key, as webhooks would wait without anyone noticing. */
  isReady(): boolean {
    return this.relay?.isReady() ?? false;
  }

  async stop(): Promise<void> {
    await this.relay?.stop();
  }

  private startRelay({ dataSource, redis, registry, logger }: ModuleContext): void {
    const { config, overrides } = this;
    const signing = overrides.signing ?? createRelaySigningService(config, registry);
    if (signing === undefined) {
      logger.error('relay_without_key', { signer_backend: config.SIGNER_BACKEND });
      return;
    }
    const transactionReader =
      overrides.transactionReader ?? this.createTransactionReader(registry, logger);
    this.relay = new Relay({
      dataSource,
      databaseUrl: config.DATABASE_URL,
      redis,
      signing,
      transactionReader,
      signaturesPerSecond: config.RELAY_SIGNATURES_PER_SECOND,
      pollMs: config.RELAY_POLL_MS,
      maxAttempts: config.RELAY_MAX_ATTEMPTS,
      httpTimeoutMs: config.RELAY_HTTP_TIMEOUT_MS,
      verifyTimeoutMs: config.RELAY_VERIFY_TIMEOUT_MS,
      allowLocalhost: config.ALLOW_LOCAL_WEBHOOKS,
      liveUpdates: this.createLiveUpdates(dataSource, logger),
      logger,
    });
    this.relay.start();
    logger.info('relay_started', { signer_backend: config.SIGNER_BACKEND });
  }

  private createTransactionReader(
    registry: ModuleContext['registry'],
    logger: ModuleContext['logger'],
  ): TransactionReader {
    const client = registry.client;
    const pools = new Map<string, RpcProviderPool>();
    const confirmationsByNetwork = new Map<string, number>();
    const resolved = resolveProviders(this.config, listServedNetworks(client));
    for (const { network, providers, confirmations } of resolved) {
      pools.set(
        network.caip2,
        createProviderPool({
          network,
          providers,
          answerWithinMs: this.config.RELAY_VERIFY_TIMEOUT_MS,
          logger,
        }),
      );
      if (confirmations !== undefined) {
        confirmationsByNetwork.set(network.caip2, confirmations);
      }
    }
    return createTransactionReader({ registry: client, pools, confirmationsByNetwork });
  }

  private createLiveUpdates(
    dataSource: ModuleContext['dataSource'],
    logger: ModuleContext['logger'],
  ): LiveUpdates | undefined {
    const { REALTIME_PUSH_URL, REALTIME_PUSH_AUTH_MODE, REALTIME_PUSH_AUDIENCE } = this.config;
    if (REALTIME_PUSH_URL === undefined) return undefined;
    const baseUrl = REALTIME_PUSH_URL.replace(/\/+$/, '');
    return new LiveUpdates({
      dataSource,
      baseUrl,
      getToken:
        REALTIME_PUSH_AUTH_MODE === 'gcp_oidc'
          ? createIdentityTokenSource(REALTIME_PUSH_AUDIENCE ?? baseUrl)
          : undefined,
      logger,
    });
  }
}
