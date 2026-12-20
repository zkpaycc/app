import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiRuntimeService, createApiNestApp } from '@app/api';
import { RegistryProvider, RpcProviderPool } from '@app/chain';
import {
  PaymentEntity,
  SettlementEntity,
  SweepJobEntity,
  SweepTransactionEntity,
  createAppDataSource,
} from '@app/db';
import { parseApiConfig } from '@app/domain';
import { BlockFollowerWorker, EvmMonitorAdapter, WatchSetManager } from '@app/monitor';
import { RelayEngine } from '@app/relay';
import {
  LocalDevKeyBackend,
  SigningService,
  WEBHOOK_DOMAIN,
  WEBHOOK_TYPES,
} from '@app/signing';
import {
  CORE_TERM_TAGS,
  FAMILY_CODES,
  encodeId,
} from '@zkpay/core';
import {
  createEip155Reader,
  schemeConstants as evmSchemeConstants,
} from '@zkpay/family-evm';
import { buildDeployFactoryTx } from '@zkpay/family-evm/sweep';
import type { Snapshot } from '@zkpay/registry';
import { Redis } from 'ioredis';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { keccak256, recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DualSourcePriceReader,
  computeFeeSplit,
  computeThresholdsFromCosts,
  evaluateSweepEconomics,
  upsertAssetPolicyWithHysteresis,
} from './economics.js';
import { EvmSweepExecutor } from './executors/evm.js';
import { isHeldByFirstSweepRule, selectSweepCandidates } from './selector.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';

// Public Foundry Anvil test accounts (never production keys)
const ANVIL_KEY_0: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ANVIL_ADDR_0: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ANVIL_PAYER_1: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const MERCHANT_DEST: Address = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

function findAnvilBinary(): string | null {
  const candidates = [
    process.env['ANVIL_BIN'],
    '/tmp/zkpay-tools/foundry-1.11.0/anvil',
    'anvil',
  ].filter((c): c is string => typeof c === 'string' && c.length > 0);
  for (const bin of candidates) {
    if (bin.includes('/') && !existsSync(bin)) continue;
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.includes('anvil')) {
      return bin;
    }
  }
  return null;
}

async function anvilRpc<T>(url: string, method: string, params: readonly unknown[] = []): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: T; error?: { message?: string } };
  if (body.error !== undefined) {
    throw new Error(`Anvil ${method} failed: ${body.error.message ?? 'unknown'}`);
  }
  return body.result as T;
}

async function waitForAnvil(url: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await anvilRpc<string>(url, 'eth_chainId');
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 80));
    }
  }
  throw new Error('Timed out waiting for Anvil RPC');
}

async function waitForReceipt(
  url: string,
  txHash: Hex,
  timeoutMs = 5_000,
): Promise<{ status: Hex; blockNumber: Hex }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const receipt = await anvilRpc<{ status: Hex; blockNumber: Hex } | null>(
      url,
      'eth_getTransactionReceipt',
      [txHash],
    );
    if (receipt !== null) return receipt;
    await new Promise((r) => setTimeout(r, 25));
  }
  const tx = await anvilRpc<unknown>(url, 'eth_getTransactionByHash', [txHash]);
  throw new Error(`Timed out waiting for Anvil receipt for ${txHash}; tx=${JSON.stringify(tx)}`);
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.replace(/^0x/i, ''), 'hex'));
}

function encodeMinimalUint(v: bigint): Uint8Array {
  const h = v.toString(16);
  return hexToBytes(h.length % 2 === 0 ? h : `0${h}`);
}

describe('apps/sweeper economics, selection rules & full 4-process Anvil E2E (SWP-01..05, D-40, D-126, D-139)', () => {
  let dataSource: DataSource;
  let redis: Redis;

  beforeAll(async () => {
    dataSource = createAppDataSource(DATABASE_URL);
    redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
    await dataSource.initialize();
    await dataSource.runMigrations();
  });

  afterAll(async () => {
    const tasks: Array<Promise<unknown>> = [redis.quit()];
    if (dataSource.isInitialized) tasks.push(dataSource.destroy());
    await Promise.allSettled(tasks);
  });

  it('SWP-02 & D-139: verifies fee math, dust refusal, dual-source fail-closed price reader, and 20% hysteresis', async () => {
    // 1 base unit -> fee = 1, merchant = 0 -> refused (`D-139`)
    expect(computeFeeSplit(1n)).toEqual({ balance: 1n, feeAmount: 1n, merchantAmount: 0n });
    const dustDecision = evaluateSweepEconomics({
      balance: 1n,
      assetDecimals: 6,
      assetPriceUsd: 1,
      effectiveSweepThreshold: 0n,
      expectedCostUsd: 0,
    });
    expect(dustDecision.shouldSweep).toBe(false);
    expect(dustDecision.reason).toBe('zero_or_dust');

    // Orientation example from docs/05-backend/sweeper.md: $0.0114 cost at margin 1.5 -> $3.42 threshold
    const thresholds = computeThresholdsFromCosts({
      firstSweepCostUsd: 0.0228,
      repeatSweepCostUsd: 0.0114,
      assetPriceUsd: 1.0,
      assetDecimals: 6,
      registryThreshold: 1_000_000n,
      margin: 1.5,
    });
    expect(thresholds.sweepThreshold).toBe(3_420_000n);
    expect(thresholds.minAmount).toBe(6_840_000n);

    // Dual-source price reader: stale (>10m) and >2% disagreement fail closed (`null`)
    const nowMs = 1_700_000_000_000;
    const staleReader = new DualSourcePriceReader({
      primary: () => Promise.resolve({ priceUsd: 3000, observedAtMs: nowMs - 11 * 60_000, source: 'a' }),
      secondary: () => Promise.resolve({ priceUsd: 3000, observedAtMs: nowMs, source: 'b' }),
      nowMsFn: () => nowMs,
    });
    expect(await staleReader.getPriceUsd('ETH')).toBeNull();

    const disagreeReader = new DualSourcePriceReader({
      primary: () => Promise.resolve({ priceUsd: 3000, observedAtMs: nowMs, source: 'a' }),
      secondary: () => Promise.resolve({ priceUsd: 3100, observedAtMs: nowMs, source: 'b' }),
      nowMsFn: () => nowMs,
    });
    expect(await disagreeReader.getPriceUsd('ETH')).toBeNull();

    const healthyReader = new DualSourcePriceReader({
      primary: () => Promise.resolve({ priceUsd: 3000, observedAtMs: nowMs, source: 'a' }),
      secondary: () => Promise.resolve({ priceUsd: 3020, observedAtMs: nowMs, source: 'b' }),
      nowMsFn: () => nowMs,
    });
    const okPrice = await healthyReader.getPriceUsd('ETH');
    expect(okPrice?.priceUsd).toBe(3010);

    // 20% hysteresis on `asset_policies`: 15% keeps value + refreshes computed_at, 25% updates
    await dataSource.query(`DELETE FROM asset_policies WHERE network = 'eip155:8453'`);
    const t0 = new Date('2026-12-20T00:00:00Z');
    const first = await upsertAssetPolicyWithHysteresis(dataSource, {
      network: 'eip155:8453',
      asset: 'eip155:8453/slip44:60',
      minAmount: 1000n,
      sweepThreshold: 1000n,
      inputs: { run: 1 },
      now: t0,
    });
    expect(first.changed).toBe(true);

    const t1 = new Date('2026-12-20T01:00:00Z');
    const minor = await upsertAssetPolicyWithHysteresis(dataSource, {
      network: 'eip155:8453',
      asset: 'eip155:8453/slip44:60',
      minAmount: 1150n,
      sweepThreshold: 1150n,
      inputs: { run: 2 },
      now: t1,
    });
    expect(minor.changed).toBe(false);
    expect(minor.row.sweepThreshold).toBe('1000');
    expect(minor.row.computedAt.getTime()).toBe(t1.getTime());

    const major = await upsertAssetPolicyWithHysteresis(dataSource, {
      network: 'eip155:8453',
      asset: 'eip155:8453/slip44:60',
      minAmount: 1250n,
      sweepThreshold: 1250n,
      inputs: { run: 3 },
      now: new Date('2026-12-20T02:00:00Z'),
    });
    expect(major.changed).toBe(true);
    expect(major.row.sweepThreshold).toBe('1250');
  });

  it('SWP-01 & D-40: enforces 30-min checkout activity hold on undeployed EVM native payments and ignores Solana/token-only', () => {
    const now = new Date('2026-12-20T12:00:00Z');
    // 10 min ago -> HELD
    expect(
      isHeldByFirstSweepRule({
        family: 'eip155',
        paymentAsset: 'eip155:8453/slip44:60',
        kind: 'single',
        lastCheckoutActivityAt: new Date(now.getTime() - 10 * 60_000),
        depositAlreadyDeployed: false,
        now,
      }),
    ).toBe(true);

    // 31 min ago -> ALLOWED
    expect(
      isHeldByFirstSweepRule({
        family: 'eip155',
        paymentAsset: 'eip155:8453/slip44:60',
        kind: 'single',
        lastCheckoutActivityAt: new Date(now.getTime() - 31 * 60_000),
        depositAlreadyDeployed: false,
        now,
      }),
    ).toBe(false);

    // Reusable native EVM -> ALWAYS HELD
    expect(
      isHeldByFirstSweepRule({
        family: 'eip155',
        paymentAsset: 'eip155:8453/slip44:60',
        kind: 'reusable',
        lastCheckoutActivityAt: null,
        depositAlreadyDeployed: false,
        now,
      }),
    ).toBe(true);

    // Token-only EVM or Solana -> NEVER HELD
    expect(
      isHeldByFirstSweepRule({
        family: 'eip155',
        paymentAsset: 'eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        kind: 'single',
        lastCheckoutActivityAt: new Date(now.getTime() - 60_000),
        depositAlreadyDeployed: false,
        now,
      }),
    ).toBe(false);
    expect(
      isHeldByFirstSweepRule({
        family: 'solana',
        paymentAsset: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1/slip44:501',
        kind: 'single',
        lastCheckoutActivityAt: new Date(now.getTime() - 60_000),
        depositAlreadyDeployed: false,
        now,
      }),
    ).toBe(false);
  });

  const anvilBin = findAnvilBinary();
  const requireAnvil = process.env['ZKPAY_REQUIRE_ANVIL'] === '1';
  const describeAnvil = anvilBin !== null || requireAnvil ? describe : describe.skip;

  describeAnvil('FULL 4-PROCESS E2E ON REAL FOUNDRY ANVIL (api + monitor + sweeper + relay + Postgres + Redis)', () => {
    let anvilProc: ChildProcess | undefined;
    let anvilUrl = '';
    let tempDir = '';
    let webhookServer: Server | undefined;

    afterAll(async () => {
      if (webhookServer !== undefined) {
        await new Promise<void>((r) => {
          webhookServer?.close(() => {
            r();
          });
        });
      }
      if (anvilProc !== undefined) {
        anvilProc.kill('SIGTERM');
      }
      if (tempDir.length > 0) {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('registers ETH payment via api -> pays on Anvil -> monitor confirms -> sweeper sweeps -> monitor settles -> relay delivers verified EIP-712 webhooks', async () => {
      if (anvilBin === null) {
        throw new Error('ZKPAY_REQUIRE_ANVIL=1 set but anvil binary was not found');
      }

      // 1. Clean Postgres + Redis
      await dataSource.query(`
        TRUNCATE TABLE
          delivery_attempts, deliveries, events, webhook_endpoints,
          order_payments, orders, settlements, transfers,
          prefund_requests, watched_deposits, sweep_jobs, sweep_transactions, payments,
          destination_changes, destinations, api_keys, merchant_wallets,
          merchant_settings, action_signatures, merchants,
          idempotency_keys, asset_policies, process_heartbeats,
          monitor_blocks, monitor_address_cursors, monitor_cursors,
          monitor_leases, sweeper_leases
        RESTART IDENTITY CASCADE
      `);
      await redis.flushdb();

      // 2. Boot local Foundry Anvil with Base chainId 8453
      const port = 18_545 + Math.floor(Math.random() * 1_000);
      anvilUrl = `http://127.0.0.1:${String(port)}`;
      anvilProc = spawn(anvilBin, ['--host', '127.0.0.1', '--port', String(port), '--chain-id', '8453', '--silent'], {
        stdio: 'ignore',
      });
      await waitForAnvil(anvilUrl);

      // 3. Deploy real ZkpayDepositFactory + ZkpayDeposit through Nick's deterministic deployer (`D-32`, `D-163`)
      const deployTx = buildDeployFactoryTx(ANVIL_ADDR_0);
      const deployHash = await anvilRpc<Hex>(anvilUrl, 'eth_sendTransaction', [
        {
          from: ANVIL_ADDR_0,
          to: deployTx.to,
          data: deployTx.data,
          gas: '0x2dc6c0',
        },
      ]);
      const deployReceipt = await waitForReceipt(anvilUrl, deployHash);
      expect(deployReceipt.status).toBe('0x1');

      const scheme = evmSchemeConstants();
      const factoryCode = await anvilRpc<Hex>(anvilUrl, 'eth_getCode', [scheme.factory, 'latest']);
      expect(factoryCode.length).toBeGreaterThan(2);

      // 4. Build test registry snapshot activating Base (`eip155:8453`) with real deployed factory & depth=0 finality for Anvil
      tempDir = mkdtempSync(join(tmpdir(), 'zkpay-4proc-e2e-'));
      const require = createRequire(import.meta.url);
      const baseSnapPath = require.resolve('@zkpay/registry/snapshot.json');
      const snap = JSON.parse(readFileSync(baseSnapPath, 'utf8')) as {
        assets: Array<Record<string, unknown>>;
        networks: Array<Record<string, unknown>>;
        schemeDeployments: Array<Record<string, unknown>>;
        specRef: Record<string, unknown>;
        webhookSigners: unknown[];
      };
      for (const n of snap.networks) {
        if (n['caip2'] === 'eip155:8453') {
          n['finality'] = { kind: 'depth', value: 0, reorgWindow: 16 };
        }
      }
      for (const d of snap.schemeDeployments) {
        if (d['caip2'] === 'eip155:8453') {
          d['status'] = 'active';
          d['anchor'] = scheme.factory;
          d['treasury'] = scheme.treasury;
          d['deployBlock'] = 1;
          d['deployTx'] = deployHash;
        }
      }
      for (const a of snap.assets) {
        a['sweepThreshold'] = '1000000000000000'; // 0.001 ETH
      }
      const registryPath = join(tempDir, 'reg.json');
      const typedSnap = snap as unknown as Snapshot;
      writeFileSync(registryPath, JSON.stringify(typedSnap), 'utf8');

      const registry = new RegistryProvider({
        overridePath: registryPath,
        nodeEnv: 'test',
        enabledNetworks: ['eip155:8453'],
      });

      // 5. Start live local webhook receiver
      const receivedHooks: Array<{
        readonly rawBody: Buffer;
        readonly headers: Readonly<Record<string, string | string[] | undefined>>;
      }> = [];
      webhookServer = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => {
          chunks.push(c);
        });
        req.on('end', () => {
          receivedHooks.push({ rawBody: Buffer.concat(chunks), headers: req.headers });
          res.statusCode = 204;
          res.end();
        });
      });
      await new Promise<void>((r) => {
        webhookServer?.listen(0, '127.0.0.1', () => {
          r();
        });
      });
      const whAddr = webhookServer.address();
      const whPort = typeof whAddr === 'object' && whAddr !== null ? whAddr.port : 0;
      const webhookUrl = `http://127.0.0.1:${String(whPort)}/zkpay-hook`;

      // 6. Boot Process #1 (`apps/api`) backed by live Anvil reader for real D-111 destination check!
      const apiConfig = parseApiConfig({
        NODE_ENV: 'test',
        PORT: '0',
        DATABASE_URL,
        REDIS_URL,
        JWT_SECRET: 'four-proc-e2e-jwt-secret-minimum-32-characters',
        IP_HASH_PEPPER: 'd'.repeat(64),
        ENABLED_NETWORKS: 'eip155:8453',
        REGISTRY_OVERRIDE_PATH: registryPath,
      });
      const apiRuntime = new ApiRuntimeService({
        config: apiConfig,
        dataSource,
        redis,
        registry,
        readerOverrides: { 'eip155:8453': createEip155Reader(anvilUrl) },
        allowHttpWebhookLocalhost: true,
      });
      const apiApp = await createApiNestApp(apiRuntime);

      try {
        // Mint a real Base ETH payment for 0.1 ETH to MERCHANT_DEST
        const paymentAmount = 100_000_000_000_000_000n; // 0.1 ETH
        const idText = encodeId({
          family: FAMILY_CODES.eip155,
          scheme: 1,
          networkRef: hexToBytes('0x2105'),
          anchor: scheme.factoryBytes,
          destination: hexToBytes(MERCHANT_DEST),
          nonce: new Uint8Array(16).fill(0x55),
          terms: [{ tag: CORE_TERM_TAGS.amount, value: encodeMinimalUint(paymentAmount) }],
        });

        const regRes = await request(apiApp.getHttpServer())
          .post('/v2/payments')
          .send({ id: idText, webhook_url: webhookUrl, metadata: { cart: 'anvil-4proc' } })
          .expect(201);
        const regBody = regRes.body as {
          digest: string;
          deposit_address: Address;
          status: string;
        };
        expect(regBody.status).toBe('waiting');

        // Record balances before payment & sweep
        const merchantBefore = BigInt(
          await anvilRpc<Hex>(anvilUrl, 'eth_getBalance', [MERCHANT_DEST, 'latest']),
        );
        const treasuryBefore = BigInt(
          await anvilRpc<Hex>(anvilUrl, 'eth_getBalance', [scheme.treasury, 'latest']),
        );

        // 7. Payer sends 0.1 ETH to the derived deposit address on real Anvil!
        const payHash = await anvilRpc<Hex>(anvilUrl, 'eth_sendTransaction', [
          {
            from: ANVIL_PAYER_1,
            to: regBody.deposit_address,
            value: `0x${paymentAmount.toString(16)}`,
          },
        ]);
        const payReceipt = await waitForReceipt(anvilUrl, payHash);
        expect(payReceipt.status).toBe('0x1');

        // 8. Run Process #2 (`apps/monitor`): detect + confirm the 0.1 ETH payment!
        const pool = new RpcProviderPool({
          network: 'eip155:8453',
          providers: [
            {
              name: 'anvil',
              url: anvilUrl,
              capabilities: { trace: false, archive: true, maxLogRange: 10_000, maxOrList: 1_000 },
            },
          ],
        });
        const watch = new WatchSetManager({ dataSource, family: 'eip155' });
        await watch.reload();
        const evmAdapter = new EvmMonitorAdapter({
          network: 'eip155:8453',
          pool,
          registry: registry.client,
        });
        const monitorWorker = new BlockFollowerWorker({
          adapter: evmAdapter,
          dataSource,
          watch,
          registry: registry.client,
          holderId: 'e2e-mon',
          startBlockNumber: BigInt(payReceipt.blockNumber),
        });

        await monitorWorker.stepOnce();
        const paidRow = await dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(regBody.digest, 'hex') });
        expect(paidRow.status).toBe('paid');
        expect(paidRow.receivedConfirmed).toBe(paymentAmount.toString(10));

        // 9. Run Process #3 (`apps/sweeper`): select, simulate, sign via `@app/signing`, persist, broadcast sweep on real Anvil!
        const devBackend = new LocalDevKeyBackend({
          secp256k1Keys: { 'op-0': ANVIL_KEY_0 },
          nodeEnv: 'test',
        });
        const signingService = new SigningService({
          backend: devBackend,
          registry: registry.client,
          evmKeyId: 'op-0',
          webhookKeyIds: ['op-0'],
        });

        // Clear lastCheckoutActivityAt so D-40 hold does not block immediate test sweep
        await dataSource.query(
          `UPDATE payments SET last_checkout_activity_at = NULL WHERE digest = $1`,
          [Buffer.from(regBody.digest, 'hex')],
        );

        const candidates = await selectSweepCandidates(dataSource, registry.client, 'eip155:8453');
        expect(candidates).toHaveLength(1);

        const sweeper = new EvmSweepExecutor({
          dataSource,
          pool,
          registry: registry.client,
          signingService,
          config: {
            network: 'eip155:8453',
            maxFeePerGasWei: 500_000_000_000n,
            priorityFeeFloorWei: 1_000_000n,
            priorityFeeCapWei: 50_000_000_000n,
            bumpAfterMs: 30_000,
            broadcastUrls: [anvilUrl],
          },
        });

        const sweepRes = await sweeper.executeCandidates(candidates);
        expect(sweepRes.sweptCount).toBe(1);
        expect(sweepRes.txHash).toMatch(/^0x[0-9a-f]{64}$/);

        const tracked = await sweeper.trackBroadcastTransactions();
        expect(tracked.included).toBe(1);

        // Verify persisted sweep_transactions row & exact on-chain ETH split (99.5% merchant / 0.5% treasury)
        const txRows = await dataSource.getRepository(SweepTransactionEntity).find();
        expect(txRows).toHaveLength(1);
        expect(txRows[0]?.status).toBe('included');

        const merchantAfter = BigInt(
          await anvilRpc<Hex>(anvilUrl, 'eth_getBalance', [MERCHANT_DEST, 'latest']),
        );
        const treasuryAfter = BigInt(
          await anvilRpc<Hex>(anvilUrl, 'eth_getBalance', [scheme.treasury, 'latest']),
        );
        expect(merchantAfter - merchantBefore).toBe(99_500_000_000_000_000n);
        expect(treasuryAfter - treasuryBefore).toBe(500_000_000_000_000n);

        // 10. Monitor scans the sweep block -> decodes `Swept`, writes `settlements`, settles `sweep_jobs`, emits `payment.forwarded`!
        await monitorWorker.stepOnce();
        await monitorWorker.stop();

        const settlements = await dataSource.getRepository(SettlementEntity).find();
        expect(settlements).toHaveLength(1);
        expect(settlements[0]?.merchantAmount).toBe('99500000000000000');
        expect(settlements[0]?.feeAmount).toBe('500000000000000');

        const settledJob = await dataSource.getRepository(SweepJobEntity).find();
        expect(settledJob[0]?.state).toBe('settled');

        const finalPay = await dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(regBody.digest, 'hex') });
        expect(finalPay.status).toBe('paid');
        expect(finalPay.settlementStatus).toBe('forwarded');

        // 11. Run Process #4 (`apps/relay`): delivers EIP-712 signed `payment.confirmed` + `payment.forwarded` webhooks!
        const relay = new RelayEngine({
          dataSource,
          redis,
          signingService,
          allowHttpLocalhost: true,
          nodeEnv: 'test',
        });
        await relay.tick();
        await relay.waitForInflight();

        const receivedTypes: string[] = [];
        for (const h of receivedHooks) {
          const whId = String(h.headers['webhook-id']);
          const whTs = String(h.headers['webhook-timestamp']);
          const whSig = String(h.headers['webhook-signature']);
          const [schemeTag, , sigHex] = whSig.split(',');
          expect(schemeTag).toBe('eip712v1');

          const signer = await recoverTypedDataAddress({
            domain: WEBHOOK_DOMAIN,
            types: WEBHOOK_TYPES,
            primaryType: 'Webhook',
            message: {
              id: whId,
              timestamp: BigInt(whTs),
              bodyHash: keccak256(h.rawBody),
            },
            signature: sigHex as Hex,
          });
          expect(signer).toBe(ANVIL_ADDR_0);

          const parsed = JSON.parse(h.rawBody.toString('utf8')) as {
            type: string;
            data: { payment: { id: string; status: string; settlement_status: string } };
          };
          expect(parsed.data.payment.id).toBe(idText);
          receivedTypes.push(parsed.type);
        }

        expect(receivedTypes).toContain('payment.confirmed');
        expect(receivedTypes).toContain('payment.forwarded');
      } finally {
        apiRuntime.closeAllSseStreams();
        await apiApp.close();
      }
    });
  });
});
