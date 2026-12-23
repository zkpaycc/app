import { parseRelayConfig, type RelayConfig } from '@app/domain';
import { LogEmailTransport, type EmailTransport } from '@app/notify';
import type { ModuleContext, ProcessModule } from '@app/process-host';
import type { SigningService } from '@app/signing';
import { createGcpMetadataOidcProvider, type RealtimeAuthTokenProvider } from './oidc-token.js';
import { RelayEngine } from './relay-engine.js';
import { createRelaySigningService } from './signing-service.js';

export interface RelayModuleOverrides {
  readonly signingService?: SigningService;
  readonly emailTransport?: EmailTransport;
}

export class RelayModule implements ProcessModule {
  readonly role = 'relay';
  private readonly config: RelayConfig;
  private engine: RelayEngine | undefined;

  constructor(
    env: Readonly<Record<string, string | undefined>>,
    private readonly overrides: RelayModuleOverrides = {},
  ) {
    this.config = parseRelayConfig(env);
  }

  async start(context: ModuleContext): Promise<void> {
    const signingService =
      this.overrides.signingService ?? createRelaySigningService(this.config, context.registry);
    if (signingService === undefined) {
      context.logger.warn('relay_idle_without_webhook_key', {
        signer_backend: this.config.SIGNER_BACKEND,
      });
      return;
    }
    this.engine = this.createEngine(context, signingService);
    await this.engine.start();
    context.logger.info('relay_started', { signer_backend: this.config.SIGNER_BACKEND });
  }

  isReady(): boolean {
    return this.engine?.isRunning() ?? true;
  }

  async stop(): Promise<void> {
    await this.engine?.shutdown();
  }

  private createEngine(context: ModuleContext, signingService: SigningService): RelayEngine {
    const { config } = this;
    const realtimeAuthTokenProvider = createRealtimeAuthTokenProvider(config);
    return new RelayEngine({
      dataSource: context.dataSource,
      redis: context.redis,
      logger: context.logger,
      redisUrl: config.REDIS_URL,
      ...(config.REDIS_TLS_CA_CERT !== undefined ? { redisCaCertPem: config.REDIS_TLS_CA_CERT } : {}),
      ...(config.REALTIME_PUSH_URL !== undefined ? { realtimePushUrl: config.REALTIME_PUSH_URL } : {}),
      ...(realtimeAuthTokenProvider !== undefined ? { realtimeAuthTokenProvider } : {}),
      signingService,
      emailTransport: this.overrides.emailTransport ?? new LogEmailTransport(),
      maxConcurrency: config.RELAY_MAX_CONCURRENCY,
      pollIntervalMs: config.RELAY_POLL_MS,
      allowHttpLocalhost: config.RELAY_ALLOW_HTTP_LOCALHOST,
      nodeEnv: config.NODE_ENV,
      databaseUrlForListen: config.DATABASE_URL,
    });
  }
}

function createRealtimeAuthTokenProvider(
  config: RelayConfig,
): RealtimeAuthTokenProvider | undefined {
  if (config.REALTIME_PUSH_URL === undefined || config.REALTIME_PUSH_AUTH_MODE !== 'gcp_oidc') {
    return undefined;
  }
  return createGcpMetadataOidcProvider(
    config.REALTIME_PUSH_AUDIENCE ?? config.REALTIME_PUSH_URL.replace(/\/+$/, ''),
  );
}
