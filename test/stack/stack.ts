import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAppDataSource } from '@app/db';
import { getSnapshot, type Snapshot } from '@zkpay/registry';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { privateKeyToAddress } from 'viem/accounts';
import { openTemporaryFolder } from '../temporary-folder.js';
import { UnreliableNetwork } from '../unreliable-network.js';
import type { Api } from './api.js';
import { BaseChain } from './base-chain.js';
import { takeLiveUpdates, type LiveUpdate } from './live-updates.js';
import type { LocalChain } from './local-chain.js';
import { ServiceProcess, migrate, type Complaint } from './service-process.js';
import { Shop } from './shop.js';
import { SolanaChain } from './solana-chain.js';
import { SuiChain } from './sui-chain.js';

const PUBLIC_API = 'https://api.zkpay.cc';
const WEBHOOK_KEY = `0x${'07'.repeat(32)}` as const;

/** As Terraform sets them up. */
const API = { roles: ['api'], memoryMb: 512 };
const MONITOR = { roles: ['monitor'], memoryMb: 1_024 };
const WORKER = { roles: ['sweeper', 'relay'], memoryMb: 1_024 };

export class Stack {
  readonly answers: Answer[] = [];
  private readonly oldApis: ServiceProcess[] = [];

  private constructor(
    readonly chains: readonly LocalChain[],
    readonly waysToFirstNodes: readonly UnreliableNetwork[],
    readonly liveUpdates: readonly LiveUpdate[],
    /** What our logs must not hold. */
    readonly secrets: readonly string[],
    private readonly registry: Snapshot,
    readonly monitor: ServiceProcess,
    readonly worker: ServiceProcess,
    readonly dataSource: DataSource,
    readonly valkey: Redis,
    private api: ServiceProcess,
    private readonly env: Readonly<Record<string, string>>,
    private readonly resources: AsyncDisposableStack,
  ) {}

  static async start(): Promise<Stack> {
    await using resources = new AsyncDisposableStack();
    const base = await BaseChain.start(resources);
    const solana = await SolanaChain.start(resources);
    const sui = await SuiChain.start(resources);
    const chains: readonly LocalChain[] = [base, solana, sui];
    const firstNodes = await Promise.all(chains.map(({ node }) => UnreliableNetwork.before(node.url)));
    for (const { network } of firstNodes) resources.adopt(network, (opened) => opened.close());
    const registry = chains.reduce((changed, chain) => chain.describeIn(changed), getSnapshot());
    const registryPath = join(await openTemporaryFolder(resources), 'registry.json');
    await writeFile(registryPath, JSON.stringify(registry));
    const liveUpdates = await takeLiveUpdates(resources);
    const ownerDatabaseUrl = process.env['DATABASE_URL'] ?? '';
    const databaseUrl = process.env['SERVICE_DATABASE_URL'] ?? '';
    const valkeyUrl = process.env['REDIS_URL'] ?? '';
    const secrets = {
      JWT_SECRET: 'a-secret-of-at-least-32-characters-for-tests',
      IP_HASH_PEPPER: 'b'.repeat(64),
      LOCAL_WEBHOOK_PRIVATE_KEYS: WEBHOOK_KEY,
      ...base.operatorKey,
      ...solana.operatorKey,
      ...sui.operatorKey,
    };
    const env = {
      NODE_ENV: 'development',
      ALLOW_LOCAL_WEBHOOKS: 'true',
      DATABASE_URL: databaseUrl,
      REDIS_URL: valkeyUrl,
      REALTIME_PUSH_URL: liveUpdates.url,
      ENABLED_NETWORKS: chains.map(({ network }) => network).join(','),
      REGISTRY_OVERRIDE_PATH: registryPath,
      RPC_CONFIG_JSON: JSON.stringify({
        networks: Object.fromEntries(
          chains.map(({ network, node }, index) => [
            network,
            [
              { ...node, name: 'first', url: firstNodes[index]?.url },
              { ...node, name: 'second' },
            ],
          ]),
        ),
      }),
      ...secrets,
    };
    await migrate({ ...env, DATABASE_URL: ownerDatabaseUrl });
    const dataSource = resources.adopt(
      await createAppDataSource(ownerDatabaseUrl).initialize(),
      (connected) => connected.destroy(),
    );
    const valkey = resources.adopt(new Redis(valkeyUrl), (connected) => {
      connected.disconnect();
    });
    const [api, monitor, worker] = await Promise.all([
      ServiceProcess.start(resources, API, env),
      ServiceProcess.start(resources, MONITOR, env),
      ServiceProcess.start(resources, WORKER, env),
    ]);
    return new Stack(
      chains,
      firstNodes.map(({ network }) => network),
      liveUpdates.updates,
      [...Object.values(secrets), new URL(databaseUrl).password],
      registry,
      monitor,
      worker,
      dataSource,
      valkey,
      api,
      env,
      resources.move(),
    );
  }

  get processes(): readonly ServiceProcess[] {
    return [...this.oldApis, this.api, this.monitor, this.worker];
  }

  get complaints(): readonly Complaint[] {
    return this.processes.flatMap(({ complaints }) => complaints);
  }

  get publicApi(): Api {
    return { url: PUBLIC_API, fetch: this.fetchThroughLoadBalancer };
  }

  openShop(): Promise<Shop> {
    return Shop.open(this.resources, {
      api: this.publicApi,
      signer: privateKeyToAddress(WEBHOOK_KEY),
      snapshot: this.registry,
      chains: this.chains,
    });
  }

  async deployApi(): Promise<void> {
    const old = this.api;
    this.api = await ServiceProcess.start(this.resources, API, this.env);
    this.oldApis.push(old);
    await old.stop();
  }

  stop(): Promise<void> {
    return this.resources.disposeAsync();
  }

  private readonly fetchThroughLoadBalancer: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const at = Date.now();
    const answer = await fetch(`${this.api.url}${url.pathname}${url.search}`, init);
    this.answers.push({
      call: `${init?.method ?? 'GET'} ${url.pathname.replace(/zkpay1\w+/, '{id}')}`,
      status: answer.status,
      at,
      tookMs: Date.now() - at,
      ...(answer.ok ? {} : { problem: await answer.clone().text() }),
    });
    return answer;
  };
}

export interface Answer {
  readonly call: string;
  readonly status: number;
  readonly at: number;
  readonly tookMs: number;
  readonly problem?: string;
}
