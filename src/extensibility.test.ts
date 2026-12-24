import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiRuntimeService, createApiNestApp } from '@app/api';
import {
  BUILTIN_CHAIN_FAMILIES,
  RegistryProvider,
  RpcProviderPool,
  createPoolReaderForFamily,
  registerChainFamily,
  resolvePrimaryFamilyNetwork,
  type ChainFamilyDriver,
} from '@app/chain';
import {
  PaymentEntity,
  TransferEntity,
  createAppDataSource,
} from '@app/db';
import {
  API_ERROR_CODES,
  ApiDomainError,
  BACKEND_FAMILIES,
  BUILTIN_FAMILY_SPECS,
  canonicalAccountAddress,
  canonicalTxHashForNetwork,
  canonicalWatchAddressForFamily,
  formatAccountDisplay,
  parseApiConfig,
  registerFamilySpec,
  validateDestination,
  type BackendFamilySpec,
} from '@app/domain';
import {
  BUILTIN_MONITOR_FAMILIES,
  BlockFollowerWorker,
  WatchSetManager,
  createMonitorAdapter,
  registerMonitorFamily,
  type FamilyAdapter,
} from '@app/monitor';
import {
  BUILTIN_SIGNING_FAMILIES,
  LocalDevKeyBackend,
  SigningPolicyError,
  SigningService,
  registerSigningFamily,
  type SigningFamilyDriver,
} from '@app/signing';
import {
  BUILTIN_SWEEPER_FAMILIES,
  DualSourcePriceReader,
  SweeperNetworkWorker,
  createSweepExecutor,
  registerSweeperFamily,
  type FamilySweepExecutor,
  type SweepCandidate,
} from '@app/sweeper';
import {
  CORE_TERM_TAGS,
  FAMILY_CODES,
  encodeId,
  type AnyFamilyAdapter,
} from '@zkpay/core';
import { issueVerifiedAnchor } from '@zkpay/core/adapter-internal';
import { schemeConstants as evmSchemeConstants } from '@zkpay/family-evm';
import { buildDeployFactoryTx } from '@zkpay/family-evm/sweep';
import { ESLint } from 'eslint';
import { Redis } from 'ioredis';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import type { Address, Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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
  throw new Error(`Timed out waiting for Anvil receipt for ${txHash}`);
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.replace(/^0x/i, ''), 'hex'));
}

function encodeMinimalUint(v: bigint): Uint8Array {
  const h = v.toString(16);
  return hexToBytes(h.length % 2 === 0 ? h : `0${h}`);
}

interface MutableSnapshot {
  assets: Array<Record<string, unknown>>;
  networks: Array<Record<string, unknown>>;
  schemeDeployments: Array<Record<string, unknown>>;
  specRef: Record<string, unknown>;
  webhookSigners: unknown[];
}

function loadMutableBundledSnapshot(): MutableSnapshot {
  const require = createRequire(import.meta.url);
  const baseSnapPath = require.resolve('@zkpay/registry/snapshot.json');
  return JSON.parse(readFileSync(baseSnapPath, 'utf8')) as MutableSnapshot;
}

describe('Chain & Family Extensibility Architecture (Registry parity, Config-only chains, 4th-family plugin & ESLint boundaries)', () => {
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

  async function truncateAll(): Promise<void> {
    await dataSource.query(`
      TRUNCATE TABLE
        webhook_deliveries, events, webhook_endpoints,
        operator_txs, transfers, payments, orders,
        destinations, api_keys, merchant_wallets, merchant_actions, merchants,
        monitor_cursors
      RESTART IDENTITY CASCADE
    `);
    await redis.flushdb();
  }

  // ---------------------------------------------------------------------------
  // 1. Registry parity & contract conformance across all 5 PerFamily layers
  // ---------------------------------------------------------------------------
  it('enforces exact parity across all 5 PerFamily registries and address/tx-hash invariants', () => {
    const expected = [...BACKEND_FAMILIES].sort();
    expect(Object.keys(BUILTIN_FAMILY_SPECS).sort()).toEqual(expected);
    expect(Object.keys(BUILTIN_CHAIN_FAMILIES).sort()).toEqual(expected);
    expect(Object.keys(BUILTIN_MONITOR_FAMILIES).sort()).toEqual(expected);
    expect(Object.keys(BUILTIN_SIGNING_FAMILIES).sort()).toEqual(expected);
    expect(Object.keys(BUILTIN_SWEEPER_FAMILIES).sort()).toEqual(expected);

    const reg = new RegistryProvider();
    for (const family of BACKEND_FAMILIES) {
      const spec = BUILTIN_FAMILY_SPECS[family];
      expect(spec.family).toBe(family);
      expect(spec.sdkAdapter.family).toBe(family);
      expect(reg.adapterSet.getByFamily(family)).toBe(spec.sdkAdapter);
      expect(BUILTIN_CHAIN_FAMILIES[family].family).toBe(family);
      expect(BUILTIN_MONITOR_FAMILIES[family].family).toBe(family);
      expect(BUILTIN_SIGNING_FAMILIES[family].family).toBe(family);
      expect(BUILTIN_SWEEPER_FAMILIES[family].family).toBe(family);
    }

    // Verify canonicalization invariants without hardcoding family branches in callers
    expect(canonicalTxHashForNetwork('eip155:777777', '0xAbCd')).toBe('0xabcd');
    expect(canonicalTxHashForNetwork('solana:CustomCluster', '5xYzAbC')).toBe('5xYzAbC');
    expect(canonicalWatchAddressForFamily('eip155', '0xAbCd')).toBe('0xabcd');
    expect(canonicalWatchAddressForFamily('sui', '0x00AB')).toBe('0x00ab');
    expect(canonicalWatchAddressForFamily('solana', '5xYzAbC')).toBe('5xYzAbC');
  });

  // ---------------------------------------------------------------------------
  // 2. GOAL 1: Config-only new chains in existing families (Sui & Solana + real Anvil EVM)
  // ---------------------------------------------------------------------------
  it('Goal 1 (config-only): supports brand-new Sui and Solana networks from registry override with zero code changes', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'zkpay-ext-chains-'));
    try {
      const snap = loadMutableBundledSnapshot();
      snap.networks.push(
        {
          caip2: 'sui:customnet',
          family: 'sui',
          networkRef: '0xdeadbeef',
          name: 'Sui Customnet',
          testnet: true,
          finality: { kind: 'checkpoint', value: 1 },
          explorer: { address: 'https://example.invalid/addr/{address}', tx: 'https://example.invalid/tx/{tx}' },
        },
        {
          caip2: 'solana:CustomCluster1111111111111111111',
          family: 'solana',
          networkRef: '0x' + '11'.repeat(32),
          name: 'Solana Customnet',
          testnet: true,
          finality: { kind: 'finalized', value: 1 },
          explorer: { address: 'https://example.invalid/addr/{address}', tx: 'https://example.invalid/tx/{tx}' },
        },
      );
      const snapPath = join(tempDir, 'snapshot.json');
      writeFileSync(snapPath, JSON.stringify(snap));

      const registry = new RegistryProvider({
        overridePath: snapPath,
        nodeEnv: 'test',
        enabledNetworks: ['sui:customnet', 'solana:CustomCluster1111111111111111111'],
      });

      // Dynamic Sui networkRef map picks up the new Sui chain automatically
      expect(registry.client.getSuiNetworkRefMap()['deadbeef']).toBe('sui:customnet');
      expect(
        resolvePrimaryFamilyNetwork(registry.client, 'sui', true, ['sui:customnet']),
      ).toBe('sui:customnet');
      expect(
        resolvePrimaryFamilyNetwork(registry.client, 'solana', true, [
          'solana:CustomCluster1111111111111111111',
        ]),
      ).toBe('solana:CustomCluster1111111111111111111');

      const suiPool = new RpcProviderPool({
        network: 'sui:customnet',
        providers: [{ name: 'stub-sui', url: 'http://127.0.0.1:9', capabilities: { trace: false, archive: false, maxLogRange: 2000, maxOrList: 200 } }],
      });
      const solPool = new RpcProviderPool({
        network: 'solana:CustomCluster1111111111111111111',
        providers: [{ name: 'stub-sol', url: 'http://127.0.0.1:9', capabilities: { trace: false, archive: false, maxLogRange: 2000, maxOrList: 200 } }],
      });

      // Read-only pool readers, monitor adapters, and sweeper executors build purely from registry + family
      expect(createPoolReaderForFamily('sui', suiPool)).toBeDefined();
      expect(createPoolReaderForFamily('solana', solPool)).toBeDefined();

      const suiMon = createMonitorAdapter('sui', {
        network: 'sui:customnet',
        pool: suiPool,
        providers: suiPool.providers,
        registry: registry.client,
      });
      const solMon = createMonitorAdapter('solana', {
        network: 'solana:CustomCluster1111111111111111111',
        pool: solPool,
        providers: solPool.providers,
        registry: registry.client,
      });
      expect(suiMon?.network).toBe('sui:customnet');
      expect(solMon?.network).toBe('solana:CustomCluster1111111111111111111');

      const signing = new SigningService({
        backend: new LocalDevKeyBackend({ secp256k1Keys: { k: ANVIL_KEY_0 }, nodeEnv: 'test' }),
        registry: registry.client,
        familyKeyIds: { sui: 'k' },
      });
      const suiExec = createSweepExecutor('sui', {
        network: 'sui:customnet',
        dataSource,
        redis,
        pool: suiPool,
        providers: suiPool.providers,
        registry: registry.client,
        signingService: signing,
        margin: 1.5,
      });
      const solExec = createSweepExecutor('solana', {
        network: 'solana:CustomCluster1111111111111111111',
        dataSource,
        redis,
        pool: solPool,
        providers: solPool.providers,
        registry: registry.client,
        signingService: signing,
        margin: 1.5,
      });
      expect(suiExec?.network).toBe('sui:customnet');
      expect(solExec?.network).toBe('solana:CustomCluster1111111111111111111');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  const anvilBin = findAnvilBinary();
  const requireAnvil = process.env['ZKPAY_REQUIRE_ANVIL'] === '1';
  const describeAnvil = anvilBin !== null || requireAnvil ? describe : describe.skip;

  describeAnvil('Goal 1 (live Anvil simulation): brand-new unlisted EVM chain eip155:777777 runs full api -> monitor -> sweeper -> settlement E2E via config only', () => {
    let anvilProc: ChildProcess | undefined;
    let tempDir = '';

    afterAll(() => {
      if (anvilProc !== undefined) anvilProc.kill('SIGTERM');
      if (tempDir.length > 0) rmSync(tempDir, { recursive: true, force: true });
    });

    it('processes a full payment & sweep on unlisted chain eip155:777777 using only REGISTRY_OVERRIDE_PATH + rpcConfig', async () => {
      if (anvilBin === null) {
        throw new Error('ZKPAY_REQUIRE_ANVIL=1 set but anvil binary was not found');
      }
      await truncateAll();

      const customChainId = 777_777;
      const customCaip2 = `eip155:${String(customChainId)}`;
      const customAsset = `${customCaip2}/slip44:60`;
      const port = 19_645 + Math.floor(Math.random() * 500);
      const anvilUrl = `http://127.0.0.1:${String(port)}`;

      anvilProc = spawn(
        anvilBin,
        ['--host', '127.0.0.1', '--port', String(port), '--chain-id', String(customChainId), '--silent'],
        { stdio: 'ignore' },
      );
      await waitForAnvil(anvilUrl);

      // Deploy canonical factory on chain 777777 via Nick's proxy
      const deployTx = buildDeployFactoryTx(ANVIL_ADDR_0);
      const deployHash = await anvilRpc<Hex>(anvilUrl, 'eth_sendTransaction', [
        { from: ANVIL_ADDR_0, to: deployTx.to, data: deployTx.data, gas: '0x2dc6c0' },
      ]);
      const deployReceipt = await waitForReceipt(anvilUrl, deployHash);
      expect(deployReceipt.status).toBe('0x1');
      const scheme = evmSchemeConstants();

      // Add brand-new eip155:777777 purely in config (registry snapshot JSON)
      tempDir = mkdtempSync(join(tmpdir(), 'zkpay-chain-777777-'));
      const snap = loadMutableBundledSnapshot();
      snap.networks.push({
        caip2: customCaip2,
        family: 'eip155',
        networkRef: `0x${Buffer.from(encodeMinimalUint(BigInt(customChainId))).toString('hex')}`,
        name: 'Custom EVM 777777',
        testnet: true,
        finality: { kind: 'depth', value: 0, reorgWindow: 16 },
        explorer: {
          address: 'https://example.invalid/address/{address}',
          tx: 'https://example.invalid/tx/{tx}',
        },
      });
      snap.schemeDeployments.push({
        caip2: customCaip2,
        scheme: 'eip155/1',
        status: 'active',
        anchor: scheme.factory,
        deployTx: deployHash,
        deployBlock: Number(BigInt(deployReceipt.blockNumber)),
        treasury: scheme.treasury,
      });
      snap.assets.push({
        id: customAsset,
        network: customCaip2,
        symbol: 'ETH',
        name: 'Ether',
        decimals: 18,
        standard: 'native',
        contract: null,
        sweepThreshold: '1000000000000000',
        minAmount: '2000000000000000',
      });
      const snapPath = join(tempDir, 'snapshot-777777.json');
      writeFileSync(snapPath, JSON.stringify(snap));

      const providers = [
        {
          name: 'anvil-777777',
          url: anvilUrl,
          capabilities: { trace: false, archive: false, maxLogRange: 2000, maxOrList: 200 },
        },
      ] as const;

      const registry = new RegistryProvider({
        overridePath: snapPath,
        nodeEnv: 'test',
        enabledNetworks: [customCaip2],
      });

      const apiConfig = parseApiConfig({
        NODE_ENV: 'test',
        DATABASE_URL,
        REDIS_URL,
        PORT: '0',
        JWT_SECRET: 'z'.repeat(48),
        IP_HASH_PEPPER: 'b'.repeat(64),
        ENABLED_NETWORKS: customCaip2,
        REGISTRY_OVERRIDE_PATH: snapPath,
      });
      const runtime = new ApiRuntimeService({
        config: apiConfig,
        dataSource,
        redis,
        registry,
        rpcConfig: { networks: { [customCaip2]: [...providers] } },
      });
      const apiApp = await createApiNestApp(runtime);
      const httpServer = apiApp.getHttpServer() as Parameters<typeof request>[0];

      try {
        // 1. Register payment on brand-new chain 777777 through real API (1.0 ETH so 0.5% fee > gas * 1.5 margin)
        const amountWei = 1_000_000_000_000_000_000n; // 1.0 ETH
        const paymentId = encodeId({
          family: FAMILY_CODES.eip155,
          scheme: 1,
          networkRef: encodeMinimalUint(BigInt(customChainId)),
          anchor: hexToBytes(scheme.factory),
          destination: hexToBytes(MERCHANT_DEST),
          nonce: hexToBytes('77'.repeat(16)),
          terms: [{ tag: CORE_TERM_TAGS.amount, value: encodeMinimalUint(amountWei) }],
        });

        const regRes = await request(httpServer).post('/v2/payments').send({ id: paymentId });
        expect(regRes.status).toBe(201);
        const regBody = regRes.body as { digest: string; deposit_address: string; network: string };
        expect(regBody.network).toBe(customCaip2);

        // 2. Pay on Anvil chain 777777 & run monitor built via createMonitorAdapter (zero chain code!)
        const payHash = await anvilRpc<Hex>(anvilUrl, 'eth_sendTransaction', [
          { from: ANVIL_PAYER_1, to: regBody.deposit_address, value: `0x${amountWei.toString(16)}` },
        ]);
        const payReceipt = await waitForReceipt(anvilUrl, payHash);
        expect(payReceipt.status).toBe('0x1');

        const pool = new RpcProviderPool({ network: customCaip2, providers });
        const monitorAdapter = createMonitorAdapter('eip155', {
          network: customCaip2,
          pool,
          providers,
          registry: registry.client,
        });
        expect(monitorAdapter).toBeDefined();

        const watch = new WatchSetManager({ dataSource, family: 'eip155' });
        await watch.reload();
        const monitorWorker = new BlockFollowerWorker({
          adapter: monitorAdapter as FamilyAdapter,
          dataSource,
          redis,
          watch,
          registry: registry.client,
          holderId: 'ext-mon-777777',
          startBlockNumber: BigInt(payReceipt.blockNumber) - 1n,
        });
        await monitorWorker.stepOnce();

        const paidRow = await dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(regBody.digest, 'hex') });
        expect(paidRow.status).toBe('paid');

        // 3. Sweep via generic SweeperNetworkWorker + createSweepExecutor (zero chain code!)
        const signing = new SigningService({
          backend: new LocalDevKeyBackend({ secp256k1Keys: { 'local-eip155': ANVIL_KEY_0 }, nodeEnv: 'test' }),
          registry: registry.client,
          familyKeyIds: { eip155: 'local-eip155' },
        });
        const priceReader = new DualSourcePriceReader({
          primary: () => Promise.resolve({ priceUsd: 3_000, observedAtMs: Date.now(), source: 'a' }),
          secondary: () => Promise.resolve({ priceUsd: 3_005, observedAtMs: Date.now(), source: 'b' }),
        });
        const executor = createSweepExecutor('eip155', {
          network: customCaip2,
          dataSource,
          redis,
          pool,
          providers,
          registry: registry.client,
          signingService: signing,
          margin: 1.5,
          priceReader,
        });
        expect(executor).toBeDefined();

        const destBefore = BigInt(await anvilRpc<Hex>(anvilUrl, 'eth_getBalance', [MERCHANT_DEST, 'latest']));
        const sweeperWorker = new SweeperNetworkWorker({
          network: customCaip2,
          dataSource,
          redis,
          pool,
          registry: registry.client,
          signingService: signing,
          holderId: 'ext-swp-777777',
          ...(executor !== undefined ? { executor } : {}),
        });
        const sweepRes = await sweeperWorker.runPassOnce();
        expect(sweepRes.swept).toBe(1);

        // Mine one confirmation block and verify settlement recorded in unified `transfers` on chain 777777
        await anvilRpc<string>(anvilUrl, 'evm_mine');
        await monitorWorker.stepOnce();

        const destAfter = BigInt(await anvilRpc<Hex>(anvilUrl, 'eth_getBalance', [MERCHANT_DEST, 'latest']));
        expect(destAfter - destBefore).toBe(995_000_000_000_000_000n);

        const settlements = await dataSource.getRepository(TransferEntity).find({
          where: { network: customCaip2, direction: 'sweep', status: 'confirmed' },
        });
        expect(settlements.length).toBe(1);
        expect(settlements[0]?.amount).toBe('995000000000000000');

        const settledPay = await dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(regBody.digest, 'hex') });
        expect(settledPay.settlementStatus).toBe('forwarded');
      } finally {
        await apiApp.close();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // 3. GOAL 2: Brand-new 4th family plugin (`mockchain`) using ONLY interfaces
  // ---------------------------------------------------------------------------
  it('Goal 2 (new family via interfaces only): runs a brand-new 4th family through domain, auth, API, monitor, signing, and sweeper with zero core edits', async () => {
    await truncateAll();

    const MOCK_FAMILY = 'mockchain';
    const MOCK_FAMILY_CODE = 0x2a; // Not in FAMILY_CODES!
    const MOCK_CAIP2 = 'mockchain:mainnet';
    const MOCK_ASSET = 'mockchain:mainnet/slip44:9999';
    const MOCK_ANCHOR_HEX = 'aa'.repeat(20);
    const MOCK_ANCHOR_ADDR = `mc1${MOCK_ANCHOR_HEX}`;
    const MOCK_DEST_HEX = 'bb'.repeat(20);
    const MOCK_DEST_ADDR = `mc1${MOCK_DEST_HEX}`;
    const MOCK_WALLET_HEX = 'cc'.repeat(20);
    const MOCK_WALLET_ADDR = `mc1${MOCK_WALLET_HEX}`;
    const MOCK_HMAC_SECRET = 'mockchain-test-auth-secret';

    const parseMockAddr = (text: string): Uint8Array => {
      const clean = text.trim().toLowerCase();
      if (!/^mc1[0-9a-f]{40}$/.test(clean)) {
        throw new RangeError(`Invalid mockchain address: ${text}`);
      }
      return hexToBytes(clean.slice(3));
    };
    const formatMockAddr = (bytes: Uint8Array): string => `mc1${Buffer.from(bytes).toString('hex')}`;

    const mockSdkAdapter: AnyFamilyAdapter = {
      family: MOCK_FAMILY,
      code: MOCK_FAMILY_CODE,
      schemes: [1],
      parseAddress: parseMockAddr,
      formatAddress: formatMockAddr,
      checkAnchor(id) {
        return Promise.resolve({
          status: 'verified',
          anchor: issueVerifiedAnchor({
            family: MOCK_FAMILY,
            scheme: id.fields.scheme,
            anchor: id.fields.anchor,
            network: id.fields.networkRef,
            source: 'offline',
            constants: {},
          }),
        });
      },
      deriveDeposit(id) {
        // Deterministic 20-byte mock deposit from destination ^ nonce
        const raw = new Uint8Array(20);
        for (let i = 0; i < 20; i += 1) {
          raw[i] = (id.fields.destination[i] ?? 0) ^ (id.fields.nonce[i % id.fields.nonce.length] ?? 0);
        }
        return Promise.resolve({
          family: MOCK_FAMILY,
          scheme: id.fields.scheme,
          address: formatMockAddr(raw),
          raw,
          extras: {},
        });
      },
      paymentRequest(_id, deposit) {
        return { kind: 'address', address: deposit.address };
      },
      readBalances(_deposit, assets) {
        return Promise.resolve(assets.map((asset) => ({ asset, amount: 0n })));
      },
      checkDestination(destination) {
        if (destination[0] === 0xff) {
          return Promise.resolve({ status: 'refused', code: 'mock_blacklisted' });
        }
        return Promise.resolve({ status: 'accepted' });
      },
      createReader() {
        return { kind: 'mock-reader' };
      },
    };

    const mockSpec: BackendFamilySpec = {
      family: MOCK_FAMILY,
      sdkAdapter: mockSdkAdapter,
      depositByteLength: 20,
      addressCaseInsensitive: true,
      txHashCaseInsensitive: false,
      capabilities: {
        sharedWatchSetAcrossNetworks: false,
        supportsReusableNative: true,
        requiresFirstSweepActivityHold: false,
        supportsWrongNetworkRecovery: false,
      },
      canonicalAccountAddress: (input) => formatMockAddr(parseMockAddr(input)),
      formatAccountDisplay: (stored) => stored.toUpperCase().replace(/^MC1/, 'mc1'),
      formatRawBytes: (raw) => formatMockAddr(raw),
      prefundReason: () => 'mock_gas_topup',
      checkDestinationWarnings: () =>
        Promise.resolve([{ code: 'mock_new_account', message: 'Mockchain fresh destination notice.' }]),
    };

    const mockChainDriver: ChainFamilyDriver = {
      family: MOCK_FAMILY,
      createReader: () => ({ kind: 'mock-pool-reader' }),
      auth: {
        issueSignInChallenge(ctx) {
          if (ctx.address === undefined || ctx.address.length === 0) {
            throw new ApiDomainError(400, API_ERROR_CODES.invalidRequest, 'address required');
          }
          const addr = canonicalAccountAddress(MOCK_FAMILY, ctx.address);
          const text = `MockChain Sign-In\nAddress: ${addr}\nNonce: ${ctx.nonce}`;
          return {
            stored: { family: MOCK_FAMILY, origin: ctx.origin, t: ctx.nowMs, address: addr, text },
            responseExtra: { text },
          };
        },
        extractSignInNonce(body) {
          if (typeof body['nonce'] !== 'string' || body['nonce'].length === 0) {
            throw new ApiDomainError(401, API_ERROR_CODES.siweInvalid, 'missing nonce');
          }
          return body['nonce'];
        },
        verifySignIn(ctx) {
          const text = ctx.stored.text ?? '';
          const expectedSig = createHmac('sha256', MOCK_HMAC_SECRET).update(text).digest('hex');
          if (ctx.body['signature'] !== expectedSig || ctx.stored.address === undefined) {
            throw new ApiDomainError(401, API_ERROR_CODES.siweInvalid, 'invalid mockchain signature');
          }
          const chain =
            resolvePrimaryFamilyNetwork(ctx.registry, MOCK_FAMILY, false, ctx.enabledNetworks) ??
            MOCK_CAIP2;
          return Promise.resolve({
            account: `${chain}:${ctx.stored.address}`,
            family: MOCK_FAMILY,
            address: ctx.stored.address,
            chain,
            wallet: 'eoa',
          });
        },
        verifyTextSignature(ctx) {
          const expected = createHmac('sha256', MOCK_HMAC_SECRET).update(ctx.text).digest('hex');
          return Promise.resolve(ctx.signature === expected);
        },
      },
    };

    const mockSignDriver: SigningFamilyDriver<
      { readonly network: string; readonly allowed: boolean; readonly fee: bigint },
      { readonly mockSig: string }
    > = {
      family: MOCK_FAMILY,
      keyEnv: {
        curve: 'secp256k1',
        kmsEnvVar: 'KMS_MOCKCHAIN_KEY_NAME',
        localEnvVar: 'LOCAL_MOCKCHAIN_PRIVATE_KEY',
        localKeyId: 'local-mockchain',
      },
      signSweep(ctx, req) {
        if (!req.allowed) {
          throw new SigningPolicyError('mock_disallowed', 'Mockchain policy refused');
        }
        ctx.reserveGasCap(req.network, req.fee);
        return Promise.resolve({ mockSig: `signed-by-${ctx.keyId}` });
      },
    };

    let mockDepositBlockData: {
      depositAddress: string;
      depositBytes: Uint8Array;
      amount: bigint;
    } | null = null;

    const sweptByMockExecutor: SweepCandidate[] = [];

    const cleanupFns = [
      registerFamilySpec(mockSpec),
      registerChainFamily(mockChainDriver),
      registerMonitorFamily({
        family: MOCK_FAMILY,
        createAdapter({ network }) {
          const adapter: FamilyAdapter = {
            family: MOCK_FAMILY,
            network,
            mode: 'block_follower',
            tip: () => Promise.resolve({ number: 2n, hash: 'mc-blk-2' }),
            finalHead: () => Promise.resolve({ number: 2n, hash: 'mc-blk-2' }),
            finalBlockHash: (height) => Promise.resolve(`mc-blk-${height.toString(10)}`),
            block: (ref) => {
              const n = typeof ref === 'bigint' ? ref : ref.number;
              return Promise.resolve({
                number: n,
                hash: `mc-blk-${n.toString(10)}`,
                parentHash: `mc-blk-${(n - 1n).toString(10)}`,
                time: new Date('2026-12-21T00:00:00Z'),
              });
            },
            scan(header, watch) {
              if (header.number !== 1n || mockDepositBlockData === null) return Promise.resolve([]);
              if (!watch.mayContain(mockDepositBlockData.depositAddress)) return Promise.resolve([]);
              return Promise.resolve([
                {
                  network,
                  txHash: 'McTxCaseSensitive01',
                  source: 'mc:0',
                  blockNumber: header.number,
                  blockHash: header.hash,
                  blockTime: header.time,
                  deposit: mockDepositBlockData.depositAddress,
                  depositBytes: mockDepositBlockData.depositBytes,
                  asset: MOCK_ASSET,
                  amount: mockDepositBlockData.amount,
                  succeeded: true,
                  internal: false,
                  method: 'mock-block',
                },
              ]);
            },
            sweepFacts: () => Promise.resolve([]),
          };
          return adapter;
        },
      }),
      registerSigningFamily(mockSignDriver),
      registerSweeperFamily({
        family: MOCK_FAMILY,
        createExecutor({ network }): FamilySweepExecutor {
          return {
            family: MOCK_FAMILY,
            network,
            trackBroadcastTransactions: () => Promise.resolve({ included: 0, bumped: 0 }),
            executeCandidates(candidates) {
              sweptByMockExecutor.push(...candidates);
              return Promise.resolve({ sweptCount: candidates.length });
            },
          };
        },
      }),
    ];

    const tempDir = mkdtempSync(join(tmpdir(), 'zkpay-mockchain-'));
    try {
      const snap = loadMutableBundledSnapshot();
      snap.networks.push({
        caip2: MOCK_CAIP2,
        family: MOCK_FAMILY,
        networkRef: '0x01',
        name: 'MockChain Mainnet',
        testnet: false,
        finality: { kind: 'depth', value: 1, reorgWindow: 4 },
        explorer: { address: 'https://mock.invalid/a/{address}', tx: 'https://mock.invalid/t/{tx}' },
      });
      snap.schemeDeployments.push({
        caip2: MOCK_CAIP2,
        scheme: 'mockchain/1',
        status: 'active',
        anchor: MOCK_ANCHOR_ADDR,
        deployTx: 'McDeployTx01',
        deployBlock: 0,
        treasury: MOCK_ANCHOR_ADDR,
      });
      snap.assets.push({
        id: MOCK_ASSET,
        network: MOCK_CAIP2,
        symbol: 'MCK',
        name: 'MockCoin',
        decimals: 8,
        standard: 'native',
        contract: null,
        sweepThreshold: '1000',
        minAmount: '2000',
      });
      const snapPath = join(tempDir, 'snapshot-mockchain.json');
      writeFileSync(snapPath, JSON.stringify(snap));

      const registry = new RegistryProvider({
        overridePath: snapPath,
        nodeEnv: 'test',
        enabledNetworks: [MOCK_CAIP2],
      });

      // A. Domain helpers & destination validation work automatically for mockchain
      expect(canonicalAccountAddress(MOCK_FAMILY, MOCK_WALLET_ADDR.toUpperCase())).toBe(MOCK_WALLET_ADDR);
      expect(formatAccountDisplay(MOCK_FAMILY, MOCK_WALLET_ADDR)).toBe(
        `mc1${MOCK_WALLET_HEX.toUpperCase()}`,
      );
      expect(canonicalTxHashForNetwork(MOCK_CAIP2, 'McTxCaseSensitive01')).toBe('McTxCaseSensitive01');

      const destCheckOk = await validateDestination({
        network: MOCK_CAIP2,
        destination: MOCK_DEST_ADDR,
        assets: [MOCK_ASSET],
        registry: registry.client,
        reader: { kind: 'mock-reader' },
      });
      expect(destCheckOk.valid).toBe(true);
      expect(destCheckOk.warnings[0]?.code).toBe('mock_new_account');

      // B. API Auth (nonce + session JWT) works automatically for mockchain!
      const providers = [
        {
          name: 'mock-node',
          url: 'http://127.0.0.1:9',
          capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
      ] as const;
      const apiConfig = parseApiConfig({
        NODE_ENV: 'test',
        DATABASE_URL,
        REDIS_URL,
        PORT: '0',
        JWT_SECRET: 'm'.repeat(48),
        IP_HASH_PEPPER: 'c'.repeat(64),
        ENABLED_NETWORKS: MOCK_CAIP2,
        REGISTRY_OVERRIDE_PATH: snapPath,
      });
      const runtime = new ApiRuntimeService({
        config: apiConfig,
        dataSource,
        redis,
        registry,
        rpcConfig: { networks: { [MOCK_CAIP2]: [...providers] } },
      });
      const apiApp = await createApiNestApp(runtime);
      const httpServer = apiApp.getHttpServer() as Parameters<typeof request>[0];

      try {
        const nonceRes = await request(httpServer)
          .get('/v2/auth/nonce')
          .query({ family: MOCK_FAMILY, address: MOCK_WALLET_ADDR })
          .set('origin', 'https://app.zkpay.cc');
        expect(nonceRes.status).toBe(200);
        const nonceBody = nonceRes.body as { nonce: string; text: string };
        const sig = createHmac('sha256', MOCK_HMAC_SECRET).update(nonceBody.text).digest('hex');

        const sessRes = await request(httpServer)
          .post('/v2/auth/session')
          .send({ family: MOCK_FAMILY, nonce: nonceBody.nonce, signature: sig });
        expect(sessRes.status).toBe(200);
        const sessBody = sessRes.body as { token: string; account: string };
        expect(sessBody.account).toBe(`${MOCK_CAIP2}:${MOCK_WALLET_ADDR}`);

        // C. Register mockchain payment via POST /v2/payments (including custom extra watched accounts!)
        const amount = 50_000n;
        const mockId = encodeId({
          family: MOCK_FAMILY_CODE,
          scheme: 1,
          networkRef: Uint8Array.from([0x01]),
          anchor: hexToBytes(MOCK_ANCHOR_HEX),
          destination: hexToBytes(MOCK_DEST_HEX),
          nonce: hexToBytes('42'.repeat(16)),
          terms: [{ tag: CORE_TERM_TAGS.amount, value: encodeMinimalUint(amount) }],
        });

        const payRes = await request(httpServer).post('/v2/payments').send({ id: mockId });
        expect(payRes.status).toBe(201);
        const payBody = payRes.body as {
          digest: string;
          deposit_address: string;
          network: string;
          asset: string;
          warnings: Array<{ code: string }>;
        };
        expect(payBody.network).toBe(MOCK_CAIP2);
        expect(payBody.asset).toBe(MOCK_ASSET);
        expect(payBody.warnings[0]?.code).toBe('mock_new_account');

        // Verify `payments.watch_address` was populated directly (zero separate watch table)
        const storedMockPay = await dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payBody.digest, 'hex') });
        expect(storedMockPay.watchAddress).toBe(payBody.deposit_address.toLowerCase());

        // D. Run generic Monitor BlockFollowerWorker + WatchSetManager on mockchain!
        mockDepositBlockData = {
          depositAddress: payBody.deposit_address,
          depositBytes: parseMockAddr(payBody.deposit_address),
          amount,
        };
        const pool = new RpcProviderPool({ network: MOCK_CAIP2, providers });
        const monitorAdapter = createMonitorAdapter(MOCK_FAMILY, {
          network: MOCK_CAIP2,
          pool,
          providers,
          registry: registry.client,
        });
        expect(monitorAdapter).toBeDefined();

        const watch = new WatchSetManager({
          dataSource,
          family: MOCK_FAMILY,
          networkFilter: MOCK_CAIP2,
        });
        await watch.reload();
        const worker = new BlockFollowerWorker({
          adapter: monitorAdapter as FamilyAdapter,
          dataSource,
          redis,
          watch,
          registry: registry.client,
          holderId: 'ext-mon-mockchain',
          startBlockNumber: 0n,
        });
        await worker.stepOnce();

        const transfers = await dataSource.getRepository(TransferEntity).find({
          where: { network: MOCK_CAIP2 },
        });
        expect(transfers.length).toBe(1);
        expect(transfers[0]?.txHash).toBe('McTxCaseSensitive01'); // case preserved!
        expect(transfers[0]?.status).toBe('confirmed');

        const paid = await dataSource
          .getRepository(PaymentEntity)
          .findOneByOrFail({ digest: Buffer.from(payBody.digest, 'hex') });
        expect(paid.status).toBe('paid');

        // E. Generic SigningService.signSweep enforces allowlist & daily cap for mockchain!
        const signing = new SigningService({
          backend: new LocalDevKeyBackend({ secp256k1Keys: { 'local-mockchain': ANVIL_KEY_0 }, nodeEnv: 'test' }),
          registry: registry.client,
          familyKeyIds: { [MOCK_FAMILY]: 'local-mockchain' },
          dailyGasFeeCaps: { [MOCK_CAIP2]: 1_000n },
        });
        const signed = await signing.signSweep<{ readonly mockSig: string }>(MOCK_FAMILY, {
          network: MOCK_CAIP2,
          allowed: true,
          fee: 400n,
        });
        expect(signed.mockSig).toBe('signed-by-local-mockchain');
        await expect(
          signing.signSweep(MOCK_FAMILY, { network: MOCK_CAIP2, allowed: false, fee: 100n }),
        ).rejects.toBeInstanceOf(SigningPolicyError);
        await expect(
          signing.signSweep(MOCK_FAMILY, { network: MOCK_CAIP2, allowed: true, fee: 700n }),
        ).rejects.toBeInstanceOf(SigningPolicyError);

        // F. Generic SweeperNetworkWorker selects mockchain candidate & calls mockchain executor!
        const sweeperWorker = new SweeperNetworkWorker({
          network: MOCK_CAIP2,
          dataSource,
          redis,
          pool,
          registry: registry.client,
          signingService: signing,
          holderId: 'ext-swp-mockchain',
        });
        const pass = await sweeperWorker.runPassOnce();
        expect(pass.swept).toBe(1);
        expect(sweptByMockExecutor.length).toBe(1);
        expect(sweptByMockExecutor[0]?.family).toBe(MOCK_FAMILY);
        expect(sweptByMockExecutor[0]?.unsettledAmount).toBe(amount);
      } finally {
        await apiApp.close();
      }
    } finally {
      for (const cleanup of cleanupFns) cleanup();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // 4. Automated ESLint Architectural Boundary Verification
  // ---------------------------------------------------------------------------
  it('enforces ESLint architectural boundaries rejecting family imports, family branching, hardcoded networks, and D-167 signing leaks', async () => {
    const eslint = new ESLint({ cwd: APP_ROOT });

    const lintSnippet = async (relPath: string, code: string): Promise<string[]> => {
      const [res] = await eslint.lintText(code, { filePath: join(APP_ROOT, relPath) });
      return (res?.messages ?? []).map((m) => m.ruleId ?? 'unknown');
    };

    // Core controller importing family SDK directly -> blocked
    const sdkLeakRules = await lintSnippet(
      'apps/api/src/controllers/health.controller.ts',
      `import { eip155Adapter } from '@zkpay/family-evm';\nexport const x = eip155Adapter;\n`,
    );
    expect(sdkLeakRules).toContain('families/no-family-sdk-import');

    // Core worker branching on family name literal -> blocked
    const branchLeakRules = await lintSnippet(
      'apps/monitor/src/index.ts',
      `export function f(family: string): boolean { return family === 'eip155'; }\n`,
    );
    expect(branchLeakRules).toContain('families/no-family-branching');

    // Core state helper branching on CAIP prefix -> blocked
    const prefixLeakRules = await lintSnippet(
      'libs/domain/src/state/index.ts',
      `export function g(net: string): boolean { return net.startsWith('eip155:'); }\n`,
    );
    expect(prefixLeakRules).toContain('families/no-family-branching');

    // Core code importing NETWORKS or hardcoding CAIP-2 -> blocked
    const networkLeakRules = await lintSnippet(
      'apps/sweeper/src/selector.ts',
      `import { NETWORKS } from '@zkpay/registry';\nexport const a = NETWORKS.BASE;\nexport const b = 'eip155:8453';\n`,
    );
    expect(networkLeakRules).toContain('families/no-hardcoded-network');

    // D-167 signing boundary in apps/api -> still blocked
    const signingLeakRules = await lintSnippet(
      'apps/api/src/controllers/health.controller.ts',
      `import '@app/signing';\n`,
    );
    expect(signingLeakRules).toContain('no-restricted-imports');

    // D-89 Solana Agave 4.5 ban on getProgramAccounts -> blocked everywhere
    const gpaLeakRules = await lintSnippet(
      'apps/monitor/src/families/solana.ts',
      `export const m = 'getProgramAccounts';\n`,
    );
    expect(gpaLeakRules).toContain('no-restricted-syntax');

    // D-91 Sui JSON-RPC ban -> blocked everywhere
    const suiJsonRpcLeakRules = await lintSnippet(
      'apps/monitor/src/families/sui.ts',
      `import { SuiJsonRpcClient } from '@mysten/sui/jsonRpc';\nexport const c = SuiJsonRpcClient;\n`,
    );
    expect(suiJsonRpcLeakRules).toContain('no-restricted-imports');

    // Legitimate family adapter inside families/ IS allowed to import @zkpay/family-* and compare its family
    const allowedRules = await lintSnippet(
      'libs/domain/src/families/eip155.ts',
      `import { eip155Adapter } from '@zkpay/family-evm';\nexport const ok = eip155Adapter.family === 'eip155';\n`,
    );
    expect(allowedRules).not.toContain('families/no-family-sdk-import');
    expect(allowedRules).not.toContain('families/no-family-branching');
  });
});
