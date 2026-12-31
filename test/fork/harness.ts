import type { Server } from 'node:http';
import { ApiRuntimeService, createApiNestApp } from '@app/api';
import { RegistryProvider, RpcProviderPool, type ProviderEntry } from '@app/chain';
import {
  OperatorTxEntity,
  PaymentEntity,
  TransferEntity,
  UnsweptBalanceEntity,
  createAppDataSource,
} from '@app/db';
import { createLogger, parseApiConfig } from '@app/domain';
import { ChainMonitor, createEvmAdapter } from '@app/monitor';
import type { RelayModule } from '@app/relay';
import {
  LocalKms,
  SigningService,
  type SigningServiceOptions,
} from '@app/signing';
import {
  createNetworkSweeper,
  createSweepEngine,
  type CreateSweepEngineOptions,
  type CreateSweeperOptions,
  type NetworkSweeper,
  type SweepEngine,
} from '@app/sweeper';
import type { INestApplication } from '@nestjs/common';
import { createRegistryClient, type RegistryClient } from '@zkpay/registry';
import { mintId } from '@zkpay/sdk/mint';
import { Redis } from 'ioredis';
import request from 'supertest';
import type { Address } from 'viem';
import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { providerAt, rpcConfigOf } from '../provider-at.js';
import { startRelay } from '../relay.js';
import { DATABASE_URL, REDIS_URL } from '../stores.js';
import { AnvilChain } from './anvil-chain.js';
import { FORK_CHAINS, FORK_TEST_ACCOUNTS, type ForkProfile } from './config.js';
import { buildForkSnapshot, listedToken } from './fork-snapshot.js';
import { deployTestContracts, type DeployedTestContracts } from './test-contracts.js';
import { VerifiedWebhookReceiver } from './webhook-receiver.js';

const { merchantDestination, operatorAddress, operatorKey } = FORK_TEST_ACCOUNTS;

interface PaymentTerms {
  readonly destination?: Address;
  readonly asset?: 'ETH' | 'USDC';
  readonly amount?: bigint;
}

export interface RegisteredPayment {
  readonly id: string;
  readonly digest: Buffer;
  readonly destination: Address;
  readonly depositAddress: Address;
}

interface EngineOptions extends Partial<CreateSweepEngineOptions> {
  readonly chain?: AnvilChain;
}

interface ForkHarnessOptions {
  readonly withBase?: boolean;
  readonly withRelay?: boolean;
}

interface Services {
  readonly contracts: DeployedTestContracts;
  readonly registry: RegistryClient;
  readonly signing: SigningService;
  readonly api: INestApplication;
}

export function useForkHarness(
  profile: ForkProfile,
  options: ForkHarnessOptions = {},
): EvmForkHarness {
  const harness = new EvmForkHarness(profile, options);
  beforeAll(() => harness.start());
  beforeEach(async () => {
    await harness.reset();
    if (options.withRelay === true) await harness.startRelay();
  });
  if (options.withRelay === true) {
    afterEach(() => harness.stopRelay());
  }
  afterAll(() => harness.stop());
  return harness;
}

export class EvmForkHarness {
  readonly ethereum: AnvilChain;
  private readonly baseChain: AnvilChain | undefined;
  private nextClientIp = 1;
  readonly webhookReceiver = new VerifiedWebhookReceiver(operatorAddress);
  readonly dataSource = createAppDataSource(DATABASE_URL);
  private readonly redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
  private readonly chains: readonly AnvilChain[];
  private services: Services | undefined;
  private relay: RelayModule | undefined;

  constructor(profile: ForkProfile, options: ForkHarnessOptions = {}) {
    this.ethereum = new AnvilChain(FORK_CHAINS.ethereum, profile);
    this.baseChain = options.withBase === true ? new AnvilChain(FORK_CHAINS.base) : undefined;
    this.chains = this.baseChain === undefined ? [this.ethereum] : [this.ethereum, this.baseChain];
  }

  get base(): AnvilChain {
    if (this.baseChain === undefined) {
      throw new Error('The Base fork chain is disabled; pass { withBase: true } to useForkHarness');
    }
    return this.baseChain;
  }

  get contracts(): DeployedTestContracts {
    return this.running.contracts;
  }

  private get running(): Services {
    if (this.services === undefined) throw new Error('The harness is not started');
    return this.services;
  }

  async start(): Promise<void> {
    await this.dataSource.initialize();
    await this.dataSource.runMigrations({ transaction: 'each' });
    await this.webhookReceiver.start();
    await Promise.all(this.chains.map((chain) => chain.start()));
    this.services = await this.startServices();
  }

  async stop(): Promise<void> {
    await Promise.all(this.chains.map((chain) => chain.stop()));
    await this.services?.api.close();
    this.webhookReceiver.stop();
    await Promise.allSettled([this.redis.quit(), this.dataSource.destroy()]);
  }

  async startRelay(): Promise<void> {
    const { dataSource, redis } = this;
    const registryProvider = Object.assign(new RegistryProvider(), {
      client: this.running.registry,
    });
    this.relay = await startRelay({
      dataSource,
      redis,
      registry: registryProvider,
      signing: this.running.signing,
      env: {
        RPC_CONFIG_JSON: rpcConfigOf(
          Object.fromEntries(this.chains.map((chain) => [chain.network, [providerOf(chain)]])),
        ),
      },
    });
  }

  async stopRelay(): Promise<void> {
    await this.relay?.stop();
  }

  /** Not while a relay runs, which locks these tables in another order. */
  async reset(): Promise<void> {
    await this.dataSource.query(`
      TRUNCATE TABLE
        webhook_deliveries, events, webhook_endpoints,
        operator_txs, transfers, payments,
        destinations, api_keys, merchant_wallets, merchant_actions, merchants
      RESTART IDENTITY CASCADE
    `);
    await this.redis.flushdb();
    this.webhookReceiver.rejected.length = 0;
    for (const { proxy } of this.chains) proxy.resetFaults();
    await this.ethereum.rpc('anvil_dropAllTransactions');
    await this.ethereum.rpc('evm_setAutomine', [true]);
  }

  async mintPaymentId({
    destination = merchantDestination,
    asset = 'ETH',
    amount,
  }: PaymentTerms): Promise<string> {
    const { id } = await mintId(
      { network: this.ethereum.network, asset, ...(amount !== undefined && { amount }) },
      { destination, snapshot: this.running.registry.getSnapshot() },
    );
    return id;
  }

  postPayment(id: string, webhookUrl?: string): request.Test {
    const server = this.running.api.getHttpServer() as Server;
    const n = this.nextClientIp++;
    const ip = `100.64.${String(Math.floor(n / 254))}.${String((n % 254) + 1)}`;
    return request(server)
      .post('/v2/payments')
      .set('CF-Connecting-IP', ip)
      .send({ id, webhook_url: webhookUrl });
  }

  async registerPayment({
    attachWebhook = true,
    destination = merchantDestination,
    ...terms
  }: PaymentTerms & { readonly attachWebhook?: boolean } = {}): Promise<RegisteredPayment> {
    const id = await this.mintPaymentId({ destination, ...terms });
    this.webhookReceiver.expectPayment(id, destination);
    const webhookUrl = attachWebhook ? this.webhookReceiver.url : undefined;
    const response = await this.postPayment(id, webhookUrl).expect(201);
    const { digest, deposit_address: depositAddress } = response.body as {
      readonly digest: string;
      readonly deposit_address: Address;
    };
    return { id, destination, digest: Buffer.from(digest, 'hex'), depositAddress };
  }

  createMonitor(
    firstBlock: bigint,
    chain = this.ethereum,
    depth?: number,
  ): ChainMonitor {
    const { network } = chain;
    const baseRegistry = this.running.registry;
    const registry =
      depth === undefined
        ? baseRegistry
        : createRegistryClient({
            ...baseRegistry.getSnapshot(),
            networks: baseRegistry.getSnapshot().networks.map((entry) =>
              entry.caip2 === network
                ? { ...entry, finality: { kind: 'depth', value: depth, reorgWindow: Math.max(64, depth) } }
                : entry,
            ),
          });
    return new ChainMonitor({
      adapter: createEvmAdapter({ network, pool: createPool(chain), registry }),
      dataSource: this.dataSource,
      redis: this.redis,
      registry,
      firstBlock,
    });
  }

  async recordBlocksFrom(block: bigint, chain = this.ethereum): Promise<void> {
    await this.redis.del(`zkpay:monitor:cursor:${chain.network}`);
    await chain.mineBlock();
    const monitor = this.createMonitor(block, chain);
    await monitor.runOnce();
    await monitor.stop();
  }

  createSigning(change: Partial<SigningServiceOptions> = {}): SigningService {
    return new SigningService({ ...signingOptionsWith(this.running.registry), ...change });
  }

  /** Leaves what it sent under way, for the next pass to follow. */
  createSweepEngine({ chain = this.ethereum, ...change }: EngineOptions = {}): SweepEngine {
    return createSweepEngine({ ...this.engineOptionsFor(chain), watchTimeoutMs: 0, ...change });
  }

  createSweeper(change: Partial<CreateSweeperOptions> = {}): NetworkSweeper {
    return createNetworkSweeper({
      ...this.engineOptionsFor(this.ethereum),
      leaseHolder: 'fork-test',
      pollMs: 60_000,
      ...change,
    });
  }

  /** Runs the real queue until a node is asked for this, and stops it before the node answers. */
  async stopSweeperDuring(method: string): Promise<void> {
    const sweeper = this.createSweeper();
    const stopped = new Promise<void>((resolve) => {
      this.ethereum.proxy.beforeAnswering(method, () => {
        resolve(sweeper.stop());
      });
    });
    sweeper.start();
    await stopped;
  }

  readPayment({ digest }: RegisteredPayment): Promise<PaymentEntity> {
    return this.dataSource.getRepository(PaymentEntity).findOneByOrFail({ digest });
  }

  findUnswept({ digest }: RegisteredPayment): Promise<UnsweptBalanceEntity | null> {
    return this.dataSource.getRepository(UnsweptBalanceEntity).findOneBy({ digest });
  }

  listTransfers(direction: 'in' | 'sweep'): Promise<TransferEntity[]> {
    return this.dataSource.getRepository(TransferEntity).findBy({ direction });
  }

  listForwards(): Promise<OperatorTxEntity[]> {
    return this.dataSource.getRepository(OperatorTxEntity).find({ order: { createdAt: 'ASC' } });
  }

  private engineOptionsFor(chain: AnvilChain): CreateSweepEngineOptions {
    const { registry, signing } = this.running;
    return {
      network: chain.network,
      dataSource: this.dataSource,
      redis: this.redis,
      registry,
      pool: createPool(chain),
      signing,
      margin: 1.5,
      logger: createLogger('fork-test', { sink: () => {} }),
    };
  }

  private async startServices(): Promise<Services> {
    const contracts = await deployTestContracts(this.ethereum);
    const refusedToken = listedToken(this.ethereum.network, contracts.revertingToken, 'RVT');
    const registry = createRegistryClient(buildForkSnapshot(this.chains, [refusedToken]));
    const signing = new SigningService(signingOptionsWith(registry));
    const api = await createApiNestApp(this.createApiRuntime(registry));
    return { contracts, registry, signing, api };
  }

  private createApiRuntime(registry: RegistryClient): ApiRuntimeService {
    return new ApiRuntimeService({
      config: parseApiConfig({
        NODE_ENV: 'test',
        PORT: '0',
        DATABASE_URL,
        REDIS_URL,
        JWT_SECRET: 'test02-fork-suite-jwt-secret-minimum-32-chars',
        IP_HASH_PEPPER: 'a'.repeat(64),
        ALLOW_LOCAL_WEBHOOKS: 'true',
        RPC_CONFIG_JSON: rpcConfigOf(
          Object.fromEntries(this.chains.map((chain) => [chain.network, [providerOf(chain)]])),
        ),
      }),
      dataSource: this.dataSource,
      redis: this.redis,
      registry: Object.assign(new RegistryProvider(), { client: registry }),
    });
  }
}

function signingOptionsWith(registry: RegistryClient): SigningServiceOptions {
  return {
    kms: new LocalKms({ secp256k1Keys: { operator: operatorKey }, nodeEnv: 'test' }),
    registry,
    familyKeyIds: { eip155: 'operator' },
    webhookKeyIds: ['operator'],
  };
}

function createPool(chain: AnvilChain): RpcProviderPool {
  return new RpcProviderPool({ network: chain.network, providers: [providerOf(chain)] });
}

function providerOf({ proxy }: AnvilChain): ProviderEntry {
  return providerAt(proxy.url);
}
