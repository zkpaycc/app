import { execFile } from 'node:child_process';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RegistryProvider, listConfiguredNetworks, resolveProviders } from '@app/chain';
import { PaymentEntity } from '@app/db';
import { PAYMENT_STATUSES, parseMonitorConfig, parseWorkerConfig } from '@app/domain';
import { startWorkerProcess } from '@app/process-host';
import { NETWORKS } from '@zkpay/registry';
import { mintId } from '@zkpay/sdk/mint';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { encodeAbiParameters, pad, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eventually } from '../../../test/eventually.js';
import { findFreePort } from '../../../test/free-port.js';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../test/json-rpc-server.js';
import { providerAt, rpcConfigOf } from '../../../test/provider-at.js';
import { DATABASE_URL, REDIS_URL, openEmptyDatabase } from '../../../test/stores.js';
import { openTemporaryFolder } from '../../../test/temporary-folder.js';
import { ERC20_TRANSFER_TOPIC } from './adapters/evm/evm-logs.js';
import { MonitorModule } from './index.js';

const { SEPOLIA } = NETWORKS;
const MERCHANT = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const PAYER = `0x${'12'.repeat(20)}`;
const USDC = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';

describe('a monitor that somebody else runs', () => {
  const resources = new AsyncDisposableStack();
  let folder: string;
  let dataSource: DataSource;
  let node: JsonRpcTestServer;

  beforeAll(async () => {
    folder = await openTemporaryFolder(resources);
    dataSource = resources.adopt(await openEmptyDatabase(), (source) => source.destroy());
    node = resources.adopt(await startJsonRpcServer(), (server) => {
      server.close();
    });
    const redis = new Redis(REDIS_URL);
    await redis.flushdb();
    await redis.quit();
  });

  afterAll(() => resources.disposeAsync());

  function answersPaying(to: string, amount: bigint): JsonRpcTestServer['answers'] {
    const hashOf = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
    const transactionHash = `0x${'a1'.repeat(32)}`;
    const log = {
      address: USDC,
      topics: [ERC20_TRANSFER_TOPIC, pad(PAYER as Hex), pad(to as Hex)],
      data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
    };
    const receipt = {
      transactionHash,
      blockHash: hashOf(1),
      from: PAYER,
      status: '0x1',
      logs: [log],
    };
    let tip = 1;
    const blockAt = (height: number) => ({
      number: `0x${height.toString(16)}`,
      hash: hashOf(height),
      parentHash: hashOf(height - 1),
      timestamp: '0x69460000',
      transactions:
        height === 1 ? [{ hash: transactionHash, from: PAYER, to: USDC, value: '0x0' }] : [],
    });
    const heightForTag = (tag: string): number => (tag === 'latest' ? tip : Number(BigInt(tag)));
    return {
      eth_chainId: { result: '0xaa36a7' },
      eth_blockNumber: () => ({ result: `0x${tip.toString(16)}` }),
      eth_getBlockByNumber: (tag: string) => ({ result: blockAt(heightForTag(tag)) }),
      eth_getBlockByHash: (hash: string) => ({ result: blockAt(Number(BigInt(hash))) }),
      eth_getBlockReceipts: (tag: string) => {
        const height = heightForTag(tag);
        if (height === 1) tip = 7;
        return { result: height === 1 ? [receipt] : [] };
      },
    };
  }

  it('sees the payments of its list arrive, without any secret of ours', async () => {
    const { id, deposit } = await mintId(
      { network: SEPOLIA, asset: 'USDC', amount: 5n },
      { destination: MERCHANT },
    );
    node.answers = answersPaying(deposit.address, 5n);
    const env = {
      NODE_ENV: 'production',
      PROBE_PORT: String(await findFreePort()),
      DATABASE_URL,
      REDIS_URL,
      RPC_CONFIG_JSON: rpcConfigOf({ [SEPOLIA]: [providerAt(node.url)] }),
      WATCH_IDS_PATH: join(folder, 'watch-ids.txt'),
    };
    await writeFile(env.WATCH_IDS_PATH, `# invoices\n${id}\n`);

    const host = await startWorkerProcess(parseWorkerConfig(env), [new MonitorModule(env)]);

    try {
      await eventually(
        async () => {
          const payments = await dataSource.getRepository(PaymentEntity).find();
          expect(payments).toMatchObject([{ status: 'paid', receivedConfirmed: '5' }]);
        },
        { timeout: 20_000 },
      );
      const ready = await fetch(`http://127.0.0.1:${String(host.probes.port)}/readyz`);
      expect(ready.status).toBe(200);
    } finally {
      await host.shutdown();
    }
  });
});

describe('the guide that comes with it', () => {
  it('lists every status of a payment', async () => {
    const guide = await readFile(new URL('../SELF_HOSTING.md', import.meta.url), 'utf8');
    const [, list = ''] = /`status` \(([^)]+)\)/.exec(guide) ?? [];
    const listed = list.match(/(?<=`)\w+(?=`)/g);

    expect(listed?.sort()).toEqual([...PAYMENT_STATUSES].sort());
  });
});

describe('the example that comes with it', () => {
  const PASSWORD = 'made-with-openssl';
  const SETTINGS = '.env.selfhost';
  const PROVIDERS = 'rpc.selfhost.json';
  const COMPOSE = 'docker-compose.selfhost.yml';
  const resources = new AsyncDisposableStack();
  let folder: string;

  beforeAll(async () => {
    folder = await openTemporaryFolder(resources);
    await copyShipped(COMPOSE, COMPOSE);
    await copyShipped('.env.selfhost.example', SETTINGS);
    await copyShipped('rpc.selfhost.example.json', PROVIDERS);
    await writeFile(join(folder, 'watch-ids.txt'), '');
  });

  afterAll(() => resources.disposeAsync());

  async function copyShipped(from: string, to: string): Promise<void> {
    await copyFile(fileURLToPath(new URL(`../${from}`, import.meta.url)), join(folder, to));
  }

  async function readProject(): Promise<ComposeProject> {
    const { stdout } = await promisify(execFile)(
      'docker',
      ['compose', '-f', COMPOSE, '--env-file', SETTINGS, 'config', '--format=json'],
      { cwd: folder, env: { PATH: process.env['PATH'], HOME: process.env['HOME'] } },
    );
    return JSON.parse(stdout) as ComposeProject;
  }

  it.each([COMPOSE, SETTINGS, PROVIDERS])('works without us: %s names no host of ours', async (file) => {
    expect(await readFile(join(folder, file), 'utf8')).not.toContain('zkpay.cc');
  });

  it('does not start until somebody chooses a password', async () => {
    await expect(readProject()).rejects.toThrow('POSTGRES_PASSWORD');
  });

  describe('with a password', () => {
    let project: ComposeProject;

    beforeAll(async () => {
      const settings = await readFile(join(folder, SETTINGS), 'utf8');
      const chosen = settings.replace(/^POSTGRES_PASSWORD=$/m, `POSTGRES_PASSWORD=${PASSWORD}`);
      await writeFile(join(folder, SETTINGS), chosen);
      project = await readProject();
    });

    it('uses it everywhere', () => {
      const { postgres, migrate, monitor } = project.services;

      expect(postgres.environment['POSTGRES_PASSWORD']).toBe(PASSWORD);
      expect(new URL(migrate.environment['DATABASE_URL'] ?? '').password).toBe(PASSWORD);
      expect(new URL(monitor.environment['DATABASE_URL'] ?? '').password).toBe(PASSWORD);
    });

    it('gives the monitor no setting of the services that sign or serve accounts', () => {
      expect(Object.keys(project.services.monitor.environment).sort()).toEqual([
        'DATABASE_URL',
        'POSTGRES_PASSWORD',
        'PROBE_PORT',
        'REDIS_URL',
        'RPC_CONFIG_PATH',
        'WATCH_IDS_PATH',
      ]);
    });

    it('gives the monitor settings that it takes', () => {
      const { environment, configs } = project.services.monitor;
      const onThisMachine = (path: string | undefined): string | undefined =>
        project.configs[configs.find(({ target }) => target === path)?.source ?? '']?.file;
      const env = {
        ...environment,
        RPC_CONFIG_PATH: onThisMachine(environment['RPC_CONFIG_PATH']),
        WATCH_IDS_PATH: onThisMachine(environment['WATCH_IDS_PATH']),
      };

      const config = parseMonitorConfig(env);
      const { client } = new RegistryProvider();
      const watched = resolveProviders(config, listConfiguredNetworks(config, client));
      expect(watched.map(({ network }) => network.caip2)).toEqual([SEPOLIA]);
      expect(config.WATCH_IDS_PATH).toMatch(/watch-ids\.txt$/);
    });
  });

  it('keeps what somebody fills in out of git', async () => {
    const filledIn = [SETTINGS, PROVIDERS, 'watch-ids.txt'];
    const { stdout } = await promisify(execFile)('git', ['check-ignore', ...filledIn], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
    });
    expect(stdout.trim().split('\n')).toEqual(filledIn);
  });
});

interface ComposeProject {
  readonly services: Readonly<Record<'postgres' | 'migrate' | 'monitor', ComposeService>>;
  readonly configs: Readonly<Record<string, { readonly file: string }>>;
}

interface ComposeService {
  readonly environment: Readonly<Record<string, string>>;
  readonly configs: readonly { readonly source: string; readonly target: string }[];
}
