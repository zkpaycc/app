import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { PaymentEntity } from '@app/db';
import { parseWorkerConfig } from '@app/domain';
import { startWorkerProcess } from '@app/process-host';
import { NETWORKS } from '@zkpay/registry';
import { mintId } from '@zkpay/sdk/mint';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { encodeAbiParameters, pad, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { findFreePort } from '../../../test/free-port.js';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../test/json-rpc-server.js';
import { openEmptyDatabase } from '../../../test/payments.js';
import { ERC20_TRANSFER_TOPIC } from './families/evm-logs.js';
import { MonitorModule } from './index.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const { SEPOLIA } = NETWORKS;
const MERCHANT = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const PAYER = `0x${'12'.repeat(20)}`;
const USDC = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';

describe('a monitor that somebody else runs', () => {
  let folder: string;
  let dataSource: DataSource;
  let node: JsonRpcTestServer;

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'self-hosting-'));
    dataSource = await openEmptyDatabase();
    const redis = new Redis(REDIS_URL);
    await redis.flushdb();
    await redis.quit();
    node = await startJsonRpcServer();
  });

  afterAll(async () => {
    node.close();
    await dataSource.destroy();
    await rm(folder, { recursive: true });
  });

  /** A node whose newest and final block has one transaction, which pays `to`. */
  function answersPaying(to: string, amount: bigint): JsonRpcTestServer['answers'] {
    const blockHash = `0x${'aa'.repeat(32)}`;
    const transactionHash = `0x${'a1'.repeat(32)}`;
    const block = {
      number: '0x1',
      hash: blockHash,
      parentHash: `0x${'99'.repeat(32)}`,
      timestamp: '0x69460000',
      transactions: [{ hash: transactionHash, from: PAYER, to: USDC, value: '0x0' }],
    };
    const log = {
      address: USDC,
      topics: [ERC20_TRANSFER_TOPIC, pad(PAYER as Hex), pad(to as Hex)],
      data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
    };
    const receipt = { transactionHash, blockHash, from: PAYER, status: '0x1', logs: [log] };
    return {
      eth_chainId: { result: '0xaa36a7' },
      eth_blockNumber: { result: '0x1' },
      eth_getBlockByNumber: { result: block },
      eth_getBlockByHash: { result: block },
      eth_getBlockReceipts: { result: [receipt] },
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
      ENABLED_NETWORKS: SEPOLIA,
      NETWORK_ENV: 'testnet',
      RPC_CONFIG_JSON: JSON.stringify({
        networks: { [SEPOLIA]: [{ name: 'own', url: node.url }] },
      }),
      WATCH_IDS_PATH: join(folder, 'watch-ids.txt'),
    };
    await writeFile(env.WATCH_IDS_PATH, `# invoices\n${id}\n`);

    const host = await startWorkerProcess(parseWorkerConfig(env), [new MonitorModule(env)]);

    try {
      await vi.waitFor(
        async () => {
          const payments = await dataSource.getRepository(PaymentEntity).find();
          expect(payments).toMatchObject([{ status: 'paid', receivedConfirmed: '5' }]);
        },
        { timeout: 20_000, interval: 100 },
      );
      const ready = await fetch(`http://127.0.0.1:${String(host.probes.port)}/readyz`);
      expect(ready.status).toBe(200);
    } finally {
      await host.shutdown();
    }
  });

  it('takes the example configuration that comes with it', async () => {
    const shipped = (name: string): string => fileURLToPath(new URL(`../${name}`, import.meta.url));
    const example = parseEnv(await readFile(shipped('.env.selfhost.example'), 'utf8'));
    const env = { ...example, RPC_CONFIG_PATH: shipped('rpc.selfhost.example.json') };

    expect(() => new MonitorModule(env)).not.toThrow();
    expect(parseWorkerConfig(env)).toMatchObject({ enabledNetworks: [SEPOLIA] });
  });
});
