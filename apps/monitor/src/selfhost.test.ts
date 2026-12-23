import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PaymentEntity, createAppDataSource } from '@app/db';
import { parseWorkerConfig } from '@app/domain';
import { startWorkerProcess } from '@app/process-host';
import {
  CORE_TERM_TAGS,
  FAMILY_CODES,
  decodeId,
  digest as computeDigest,
  encodeId,
} from '@zkpay/core';
import { eip155Adapter, schemeConstants as evmSchemeConstants } from '@zkpay/family-evm';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MonitorModule, parseWatchIdsText, seedWatchIdsFromFile } from './index.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const DEST_ADDR = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const SEPOLIA_USDC = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.replace(/^0x/i, ''), 'hex'));
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      srv.close(() => {
        resolvePort(port);
      });
    });
  });
}

async function startMinimalJsonRpcStub(): Promise<{
  readonly url: string;
  readonly close: () => Promise<void>;
}> {
  const zeroHash = `0x${'00'.repeat(32)}`;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      chunks.push(c);
    });
    req.on('end', () => {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const answerOne = (item: { id?: unknown; method?: string }) => {
        if (item.method === 'eth_blockNumber') {
          return { jsonrpc: '2.0', id: item.id, result: '0x1' };
        }
        if (item.method === 'eth_getBlockByNumber') {
          return {
            jsonrpc: '2.0',
            id: item.id,
            result: {
              number: '0x1',
              hash: `0x${'11'.repeat(32)}`,
              parentHash: zeroHash,
              timestamp: '0x69460000',
              transactions: [],
            },
          };
        }
        if (item.method === 'eth_getBlockReceipts') {
          return { jsonrpc: '2.0', id: item.id, result: [] };
        }
        return { jsonrpc: '2.0', id: item.id, result: '0x' };
      };

      const body = Array.isArray(parsed)
        ? parsed.map((entry) => answerOne(entry as { id?: unknown; method?: string }))
        : answerOne(parsed as { id?: unknown; method?: string });
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    });
  });

  await new Promise<void>((r) => {
    server.listen(0, '127.0.0.1', () => {
      r();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    close: async () => {
      await new Promise<void>((r) => {
        server.close(() => {
          r();
        });
      });
    },
  };
}

describe('MON-11 self-hosted monitor packaging & zero-secret production boot', () => {
  let tempDir = '';
  let rpcStub: { readonly url: string; readonly close: () => Promise<void> } | undefined;

  beforeAll(async () => {
    const ds = createAppDataSource(DATABASE_URL);
    const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
    await ds.initialize();
    try {
      await ds.runMigrations({ transaction: 'each' });
      await ds.query(`
        TRUNCATE TABLE
          webhook_deliveries, events, webhook_endpoints,
          operator_txs, transfers, payments, orders,
          destinations, api_keys, merchant_wallets, merchant_actions, merchants,
          monitor_cursors
        RESTART IDENTITY CASCADE
      `);
      await redis.flushdb();
    } finally {
      await Promise.allSettled([redis.quit(), ds.destroy()]);
    }
    tempDir = mkdtempSync(join(tmpdir(), 'zkpay-mon11-selfhost-'));
    rpcStub = await startMinimalJsonRpcStub();
  });

  afterAll(async () => {
    await rpcStub?.close();
    if (tempDir.length > 0) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('parses WATCH_IDS_PATH ignoring blanks, comments, and duplicates', () => {
    const parsed = parseWatchIdsText('# header comment\n\n  zkpay1aaa  \n# mid\nzkpay1aaa\nzkpay1bbb\n');
    expect(parsed).toEqual(['zkpay1aaa', 'zkpay1bbb']);
  });

  it('boots cleanly in NODE_ENV=production with zero zkpay secrets, seeds WATCH_IDS_PATH idempotently, and serves healthy probes', async () => {
    const scheme = evmSchemeConstants();
    const idText = encodeId({
      family: FAMILY_CODES.eip155,
      scheme: 1,
      networkRef: hexToBytes('0xaa36a7'),
      anchor: scheme.factoryBytes,
      destination: hexToBytes(DEST_ADDR),
      nonce: new Uint8Array(16).fill(0x71),
      terms: [
        { tag: CORE_TERM_TAGS.asset, value: hexToBytes(SEPOLIA_USDC) },
        { tag: CORE_TERM_TAGS.amount, value: hexToBytes('0x05f5e100') },
      ],
    });
    const decoded = decodeId(idText);
    const anchorCheck = await eip155Adapter.checkAnchor(decoded);
    expect(anchorCheck.status).toBe('verified');
    if (anchorCheck.status !== 'verified') throw new Error('expected verified anchor');
    const derived = await eip155Adapter.deriveDeposit(decoded, anchorCheck.anchor);

    const watchIdsPath = join(tempDir, 'watch-ids.txt');
    writeFileSync(watchIdsPath, `# self-hosted watch list\n${idText}\n${idText}\n`, 'utf8');

    const rpcConfigPath = join(tempDir, 'rpc.selfhost.json');
    writeFileSync(
      rpcConfigPath,
      JSON.stringify({
        networks: {
          'eip155:11155111': [
            {
              name: 'selfhost-sepolia',
              url: rpcStub?.url ?? 'http://127.0.0.1:8545',
              capabilities: { trace: false, archive: false, blockReceipts: true, maxLogRange: 2000, maxOrList: 200 },
            },
          ],
        },
      }),
      'utf8',
    );

    const probePort = await allocateFreePort();
    const env = {
      NODE_ENV: 'production',
      PROBE_PORT: String(probePort),
      DATABASE_URL,
      REDIS_URL,
      ENABLED_NETWORKS: 'eip155:11155111',
      NETWORK_ENV: 'testnet',
      RPC_CONFIG_PATH: rpcConfigPath,
      WATCH_IDS_PATH: watchIdsPath,
      IMAGE_DIGEST: 'selfhost-test',
    };
    const monitor = new MonitorModule(env, { disableChainWatch: true, pollIntervalMs: 60_000 });
    const host = await startWorkerProcess(parseWorkerConfig(env), [monitor]);

    try {
      const liveRes = await fetch(`http://127.0.0.1:${String(host.probes.port)}/livez`);
      expect(liveRes.status).toBe(200);
      const readyRes = await fetch(`http://127.0.0.1:${String(host.probes.port)}/readyz`);
      expect(readyRes.status).toBe(200);

      expect(monitor.workers.has('eip155:11155111')).toBe(true);
      const wm = monitor.watchManagers.get('eip155');
      expect(wm).toBeDefined();
      expect(wm?.mayContain(derived.address)).toBe(true);
      const resolved = await wm?.resolve(derived.address);
      expect(resolved?.deposit.toLowerCase()).toBe(derived.address.toLowerCase());

      const digestBuf = Buffer.from(computeDigest(decoded.payload));
      const stored = await host.dataSource
        .getRepository(PaymentEntity)
        .findOneByOrFail({ digest: digestBuf });
      expect(stored.registeredVia).toBe('selfhost');
      expect(stored.merchantId).toBeNull();
      expect(stored.depositAddress).toBe(derived.address);

      const secondSeed = await seedWatchIdsFromFile({
        filePath: watchIdsPath,
        dataSource: host.dataSource,
        registry: host.registry,
      });
      expect(secondSeed).toEqual({ loaded: 1, inserted: 0, skipped: 1 });
    } finally {
      await host.shutdown();
    }
  });

  it('ships self-hosting config files with zero zkpay hostnames, zero secrets, and exact version tags', () => {
    const monitorDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
    const envExample = readFileSync(join(monitorDir, '.env.selfhost.example'), 'utf8');
    const rpcExample = readFileSync(join(monitorDir, 'rpc.selfhost.example.json'), 'utf8');
    const compose = readFileSync(join(monitorDir, 'docker-compose.selfhost.yml'), 'utf8');
    const license = readFileSync(join(monitorDir, 'LICENSE'), 'utf8');
    const guide = readFileSync(join(monitorDir, 'SELF_HOSTING.md'), 'utf8');

    for (const content of [envExample, rpcExample, compose]) {
      expect(content).not.toMatch(/zkpay\.cc/i);
      expect(content).not.toMatch(/JWT_SECRET|IP_HASH_PEPPER|KMS_|LOCAL_(?:EVM|WEBHOOK)_PRIVATE_KEY|SIGNER_BACKEND/);
      expect(content).not.toMatch(/@sha256:|:latest\b/);
    }

    expect(compose).toContain('image: postgres:18.6');
    expect(compose).toContain('image: valkey/valkey:9.1.5');
    expect(compose).toContain('target: monitor-selfhost');
    expect(license).toContain('Apache License');
    expect(guide).toContain('WATCH_IDS_PATH');
  });
});
