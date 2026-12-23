import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiRuntimeService, createApiNestApp } from '@app/api';
import { RegistryProvider, RpcProviderPool, type ProviderEntry } from '@app/chain';
import { createAppDataSource } from '@app/db';
import { parseApiConfig } from '@app/domain';
import { BlockFollowerWorker, EvmMonitorAdapter, WatchSetManager } from '@app/monitor';
import { RelayEngine } from '@app/relay';
import { LocalDevKeyBackend, SigningService } from '@app/signing';
import { EvmSweepExecutor } from '@app/sweeper';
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
import type { INestApplication } from '@nestjs/common';
import { Redis } from 'ioredis';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  pad,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import {
  FORK_CHAIN_PINS,
  FORK_DATABASE_URL,
  FORK_REDIS_URL,
  FORK_TEST_ACCOUNTS,
  type ForkProfile,
} from './config.js';
import { TEST_CONTRACTS } from './fixtures/bytecodes.js';
import { RpcFaultProxy } from './rpc-fault-proxy.js';
import { VerifiedWebhookReceiver } from './webhook-receiver.js';

export const TEST_ERC20_ABI = parseAbi([
  'function mint(address to, uint256 amount) external',
  'function transfer(address to, uint256 amount) external returns (bool)',
  'function balanceOf(address account) external view returns (uint256)',
]);

export const EMIT_THEN_REVERT_ABI = parseAbi([
  'function transferThenRevert(address token, address to, uint256 amount) external',
  'function sendEthThenRevert(address to) external payable',
]);

export const ETH_FORWARDER_ABI = parseAbi([
  'function forward(address to) external payable',
]);

export const ENTRYPOINT_4337_ABI = parseAbi([
  'function handleOps((address sender, address target, uint256 value, bytes callData, bool revertAfter)[] ops) external payable',
]);

export const BATCH_7702_ABI = parseAbi([
  'function executeBatch((address target, uint256 value, bytes data)[] calls) external payable',
]);

export const MULTISEND_ABI = parseAbi([
  'function multiSend(bytes transactions) external payable',
]);

export const MINI_SAFE_ABI = parseAbi([
  'function execDelegateCall(address target, bytes data) external payable',
]);

export const UPGRADEABLE_PROXY_ABI = parseAbi([
  'function upgrade(address newImpl) external',
  'function implementation() external view returns (address)',
]);

export function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.replace(/^0x/i, ''), 'hex'));
}

export function encodeMinimalUint(v: bigint): Uint8Array {
  const h = v.toString(16);
  return hexToBytes(h.length % 2 === 0 ? h : `0${h}`);
}

export function encodeMultiSendPacked(
  calls: readonly { readonly to: Address; readonly value: bigint; readonly data: Hex }[],
): Hex {
  const chunks: Hex[] = [];
  for (const c of calls) {
    const dataClean = c.data.slice(2);
    const dataByteLen = BigInt(dataClean.length / 2);
    chunks.push(
      concatHex([
        '0x00',
        c.to,
        pad(`0x${c.value.toString(16)}`, { size: 32 }),
        pad(`0x${dataByteLen.toString(16)}`, { size: 32 }),
        c.data,
      ]),
    );
  }
  return concatHex(chunks);
}

export function findAnvilBinary(): string {
  const candidates = [
    process.env['ANVIL_BIN'],
    join(homedir(), '.foundry', 'bin', 'anvil'),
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
  throw new Error('Foundry anvil binary not found. Set ANVIL_BIN or install Foundry v1.11.0.');
}

async function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      srv.close(() => {
        resolve(port);
      });
    });
  });
}

export async function rawRpc<T>(
  url: string,
  method: string,
  params: readonly unknown[] = [],
): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: T; error?: { code?: number; message?: string } };
  if (body.error !== undefined) {
    throw new Error(
      `RPC ${method} failed (${String(body.error.code ?? '')}): ${body.error.message ?? 'unknown'}`,
    );
  }
  return body.result as T;
}

async function waitForAnvil(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await rawRpc<string>(url, 'eth_chainId');
      return;
    } catch {
      await new Promise<void>((r) => {
        setTimeout(r, 80);
      });
    }
  }
  throw new Error(`Timed out waiting for Anvil at ${url}`);
}

export interface TxReceiptInfo {
  readonly transactionHash: Hex;
  readonly blockNumber: Hex;
  readonly blockHash: Hex;
  readonly status: Hex;
  readonly contractAddress?: Address | null;
}

export async function waitForReceipt(
  url: string,
  txHash: Hex,
  timeoutMs = 10_000,
): Promise<TxReceiptInfo> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const receipt = await rawRpc<TxReceiptInfo | null>(url, 'eth_getTransactionReceipt', [txHash]);
    if (receipt !== null) return receipt;
    await new Promise<void>((r) => {
      setTimeout(r, 30);
    });
  }
  throw new Error(`Timed out waiting for receipt ${txHash} on ${url}`);
}

export interface DeployedForkFixtures {
  readonly usdc: Address;
  readonly revertingToken: Address;
  readonly emitThenRevert: Address;
  readonly ethForwarder: Address;
  readonly entryPoint4337: Address;
  readonly batch7702Delegate: Address;
  readonly multiSend: Address;
  readonly safe: Address;
  readonly acceptEthImpl: Address;
  readonly rejectEthDest: Address;
}

export interface RegisteredPaymentInfo {
  readonly id: string;
  readonly digest: string;
  readonly depositAddress: Address;
  readonly destination: Address;
  readonly status: string;
}

/**
 * Reusable real-infrastructure integration harness for `TEST-02`:
 * real Anvil nodes (`ethereum` under `osaka`/`amsterdam` + `base`), real HTTP RPC fault-injection
 * proxies, real Postgres 18.6 + migrations, real Redis 8.12.2 + BullMQ 6, real `apps/api`,
 * `apps/monitor`, `apps/sweeper`, `apps/relay`, real `@app/signing`, and real `@zkpay/sdk/webhooks`
 * `verifyWebhook` HTTP receiver.
 */
export class EvmForkHarness {
  readonly profile: ForkProfile;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly webhookReceiver: VerifiedWebhookReceiver;

  private ethAnvil: ChildProcess | undefined;
  private baseAnvil: ChildProcess | undefined;
  private ethRawUrl = '';
  private baseRawUrl = '';
  private ethProxyPrimary: RpcFaultProxy | undefined;
  private ethProxySecondary: RpcFaultProxy | undefined;
  private baseProxy: RpcFaultProxy | undefined;
  private tempDir = '';

  private _registry: RegistryProvider | undefined;
  private _signingService: SigningService | undefined;
  private _apiRuntime: ApiRuntimeService | undefined;
  private _apiApp: INestApplication | undefined;
  private _relay: RelayEngine | undefined;
  private _fixtures: DeployedForkFixtures | undefined;

  private nonceCounter = 1;

  constructor(profile: ForkProfile) {
    this.profile = profile;
    this.dataSource = createAppDataSource(FORK_DATABASE_URL);
    this.redis = new Redis(FORK_REDIS_URL, { maxRetriesPerRequest: 1 });
    this.webhookReceiver = new VerifiedWebhookReceiver({
      signerAddress: FORK_TEST_ACCOUNTS.operatorAddress,
    });
  }

  get ethUrl(): string {
    return this.ethRawUrl;
  }

  get baseUrl(): string {
    return this.baseRawUrl;
  }

  get ethProxy(): RpcFaultProxy {
    if (this.ethProxyPrimary === undefined) throw new Error('Harness not started');
    return this.ethProxyPrimary;
  }

  get ethSecondaryProxy(): RpcFaultProxy {
    if (this.ethProxySecondary === undefined) throw new Error('Harness not started');
    return this.ethProxySecondary;
  }

  get baseRpcProxy(): RpcFaultProxy {
    if (this.baseProxy === undefined) throw new Error('Harness not started');
    return this.baseProxy;
  }

  get registry(): RegistryProvider {
    if (this._registry === undefined) throw new Error('Harness not started');
    return this._registry;
  }

  get signingService(): SigningService {
    if (this._signingService === undefined) throw new Error('Harness not started');
    return this._signingService;
  }

  get apiApp(): INestApplication {
    if (this._apiApp === undefined) throw new Error('Harness not started');
    return this._apiApp;
  }

  get apiServer(): Server {
    return this.apiApp.getHttpServer() as Server;
  }

  get relay(): RelayEngine {
    if (this._relay === undefined) throw new Error('Harness not started');
    return this._relay;
  }

  get fixtures(): DeployedForkFixtures {
    if (this._fixtures === undefined) throw new Error('Harness not started');
    return this._fixtures;
  }

  async start(): Promise<void> {
    const anvilBin = findAnvilBinary();
    await this.dataSource.initialize();
    await this.dataSource.runMigrations({ transaction: 'each' });
    await this.webhookReceiver.start();

    const ethPort = await allocatePort();
    const basePort = await allocatePort();
    this.ethRawUrl = `http://127.0.0.1:${String(ethPort)}`;
    this.baseRawUrl = `http://127.0.0.1:${String(basePort)}`;

    const ethForkUrl = process.env[FORK_CHAIN_PINS.ethereum.forkUrlEnv];
    const ethArgs = [
      '--host',
      '127.0.0.1',
      '--port',
      String(ethPort),
      '--chain-id',
      String(FORK_CHAIN_PINS.ethereum.chainId),
      '--hardfork',
      this.profile,
      '--silent',
      ...(ethForkUrl !== undefined && ethForkUrl.length > 0
        ? ['--fork-url', ethForkUrl, '--fork-block-number', String(FORK_CHAIN_PINS.ethereum.pinnedBlock)]
        : []),
    ];

    const baseForkUrl = process.env[FORK_CHAIN_PINS.base.forkUrlEnv];
    const baseArgs = [
      '--host',
      '127.0.0.1',
      '--port',
      String(basePort),
      '--chain-id',
      String(FORK_CHAIN_PINS.base.chainId),
      '--silent',
      ...(baseForkUrl !== undefined && baseForkUrl.length > 0
        ? ['--fork-url', baseForkUrl, '--fork-block-number', String(FORK_CHAIN_PINS.base.pinnedBlock)]
        : []),
    ];

    this.ethAnvil = spawn(anvilBin, ethArgs, { stdio: 'ignore' });
    this.baseAnvil = spawn(anvilBin, baseArgs, { stdio: 'ignore' });
    await Promise.all([waitForAnvil(this.ethRawUrl), waitForAnvil(this.baseRawUrl)]);

    this.ethProxyPrimary = new RpcFaultProxy(this.ethRawUrl);
    this.ethProxySecondary = new RpcFaultProxy(this.ethRawUrl);
    this.baseProxy = new RpcFaultProxy(this.baseRawUrl);
    await Promise.all([
      this.ethProxyPrimary.start(),
      this.ethProxySecondary.start(),
      this.baseProxy.start(),
    ]);

    const scheme = evmSchemeConstants();

    // Deploy ZkpayDepositFactory + ZkpayDeposit via Nick's proxy on BOTH Ethereum and Base
    for (const url of [this.ethRawUrl, this.baseRawUrl]) {
      const existing = await rawRpc<Hex>(url, 'eth_getCode', [scheme.factory, 'latest']);
      if (existing === '0x' || existing.length <= 2) {
        const deployTx = buildDeployFactoryTx(FORK_TEST_ACCOUNTS.operatorAddress);
        const deployHash = await rawRpc<Hex>(url, 'eth_sendTransaction', [
          {
            from: FORK_TEST_ACCOUNTS.operatorAddress,
            to: deployTx.to,
            data: deployTx.data,
            gas: '0x989680',
          },
        ]);
        const deployReceipt = await waitForReceipt(url, deployHash);
        if (deployReceipt.status !== '0x1') {
          throw new Error(`Factory deploy reverted on ${url} under ${this.profile}`);
        }
      }
    }

    // Install real TestERC20 runtime at canonical USDC addresses on both chains
    await rawRpc(this.ethRawUrl, 'anvil_setCode', [
      FORK_CHAIN_PINS.ethereum.usdcAddress,
      TEST_CONTRACTS.TestERC20.deployedBytecode,
    ]);
    await rawRpc(this.baseRawUrl, 'anvil_setCode', [
      FORK_CHAIN_PINS.base.usdcAddress,
      TEST_CONTRACTS.TestERC20.deployedBytecode,
    ]);

    // Deploy all real Solidity helper contracts on Ethereum Anvil
    const revertingToken = await this.deployContract(this.ethRawUrl, TEST_CONTRACTS.RevertingToken.creationCode);
    const emitThenRevert = await this.deployContract(this.ethRawUrl, TEST_CONTRACTS.EmitThenRevertCaller.creationCode);
    const ethForwarder = await this.deployContract(this.ethRawUrl, TEST_CONTRACTS.EthForwarder.creationCode);
    const entryPoint4337 = await this.deployContract(this.ethRawUrl, TEST_CONTRACTS.MiniEntryPoint4337.creationCode);
    const batch7702Delegate = await this.deployContract(this.ethRawUrl, TEST_CONTRACTS.Batch7702Delegate.creationCode);
    const multiSend = await this.deployContract(this.ethRawUrl, TEST_CONTRACTS.MiniMultiSend.creationCode);
    const safe = await this.deployContract(this.ethRawUrl, TEST_CONTRACTS.MiniSafe.creationCode);
    const acceptEthImpl = await this.deployContract(this.ethRawUrl, TEST_CONTRACTS.AcceptEthImpl.creationCode);
    const rejectEthDest = await this.deployContract(this.ethRawUrl, TEST_CONTRACTS.RejectEthDestination.creationCode);

    this._fixtures = {
      usdc: FORK_CHAIN_PINS.ethereum.usdcAddress,
      revertingToken,
      emitThenRevert,
      ethForwarder,
      entryPoint4337,
      batch7702Delegate,
      multiSend,
      safe,
      acceptEthImpl,
      rejectEthDest,
    };

    // Fund payer + emitThenRevert with ample USDC on both chains
    await this.mintErc20(this.ethRawUrl, this._fixtures.usdc, FORK_TEST_ACCOUNTS.payerAddress, 10_000_000_000n);
    await this.mintErc20(this.ethRawUrl, this._fixtures.usdc, emitThenRevert, 1_000_000_000n);
    await this.mintErc20(this.baseRawUrl, FORK_CHAIN_PINS.base.usdcAddress, FORK_TEST_ACCOUNTS.payerAddress, 10_000_000_000n);

    // Build profile-specific test registry snapshot activating Ethereum (depth=1) & Base (depth=0)
    this.tempDir = mkdtempSync(join(tmpdir(), `zkpay-test02-${this.profile}-`));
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
      if (n['caip2'] === FORK_CHAIN_PINS.ethereum.caip2) {
        n['finality'] = { kind: 'depth', value: 1, reorgWindow: 16 };
        const caps = (n['capabilities'] as Record<string, unknown> | undefined) ?? {};
        caps['eip7708Logs'] = this.profile === 'amsterdam' ? 0 : null;
        caps['eip8037Rules'] = this.profile === 'amsterdam';
        n['capabilities'] = caps;
      }
      if (n['caip2'] === FORK_CHAIN_PINS.base.caip2) {
        n['finality'] = { kind: 'depth', value: 0, reorgWindow: 16 };
      }
    }

    for (const d of snap.schemeDeployments) {
      if (d['caip2'] === FORK_CHAIN_PINS.ethereum.caip2 || d['caip2'] === FORK_CHAIN_PINS.base.caip2) {
        d['status'] = 'active';
        d['anchor'] = scheme.factory;
        d['treasury'] = scheme.treasury;
        d['deployBlock'] = 1;
        d['deployTx'] = `0x${'11'.repeat(32)}`;
      }
    }

    for (const a of snap.assets) {
      if (a['standard'] === 'native') {
        a['sweepThreshold'] = '1000000000000000'; // 0.001 ETH
      } else {
        a['sweepThreshold'] = '1000000'; // 1 USDC
      }
    }

    // Register RevertingToken as an official registry asset on eip155:1 for Case 14
    snap.assets.push({
      id: `eip155:1/erc20:${revertingToken.toLowerCase()}`,
      network: 'eip155:1',
      standard: 'erc20',
      contract: revertingToken,
      symbol: 'RVT',
      name: 'Reverting Token',
      decimals: 6,
      sweepThreshold: '1000000',
    });

    const registryPath = join(this.tempDir, 'registry.json');
    writeFileSync(registryPath, JSON.stringify(snap), 'utf8');

    this._registry = new RegistryProvider({
      overridePath: registryPath,
      nodeEnv: 'test',
      enabledNetworks: [FORK_CHAIN_PINS.ethereum.caip2, FORK_CHAIN_PINS.base.caip2],
    });

    const devBackend = new LocalDevKeyBackend({
      secp256k1Keys: { 'op-0': FORK_TEST_ACCOUNTS.operatorKey },
      nodeEnv: 'test',
    });
    this._signingService = new SigningService({
      backend: devBackend,
      registry: this._registry.client,
      evmKeyId: 'op-0',
      webhookKeyIds: ['op-0'],
    });

    const apiConfig = parseApiConfig({
      NODE_ENV: 'test',
      PORT: '0',
      DATABASE_URL: FORK_DATABASE_URL,
      REDIS_URL: FORK_REDIS_URL,
      JWT_SECRET: 'test02-fork-suite-jwt-secret-minimum-32-chars',
      IP_HASH_PEPPER: 'a'.repeat(64),
      ENABLED_NETWORKS: `${FORK_CHAIN_PINS.ethereum.caip2},${FORK_CHAIN_PINS.base.caip2}`,
      REGISTRY_OVERRIDE_PATH: registryPath,
    });

    this._apiRuntime = new ApiRuntimeService({
      config: apiConfig,
      dataSource: this.dataSource,
      redis: this.redis,
      registry: this._registry,
      readerOverrides: {
        [FORK_CHAIN_PINS.ethereum.caip2]: createEip155Reader(this.ethProxyPrimary.url),
        [FORK_CHAIN_PINS.base.caip2]: createEip155Reader(this.baseProxy.url),
      },
      allowHttpWebhookLocalhost: true,
    });
    this._apiApp = await createApiNestApp(this._apiRuntime);

    this._relay = new RelayEngine({
      dataSource: this.dataSource,
      redis: this.redis,
      redisUrl: FORK_REDIS_URL,
      queueName: `zkpay-test02-${this.profile}-${String(Date.now())}`,
      signingService: this._signingService,
      pollIntervalMs: 120,
      allowHttpLocalhost: true,
      nodeEnv: 'test',
      databaseUrlForListen: FORK_DATABASE_URL,
    });
    await this._relay.start();
  }

  async stop(): Promise<void> {
    if (this._relay !== undefined) {
      await this._relay.shutdown().catch(() => {});
    }
    if (this._apiRuntime !== undefined) {
      await this._apiRuntime.closeQueues().catch(() => {});
    }
    if (this._apiApp !== undefined) {
      await this._apiApp.close().catch(() => {});
    }
    await Promise.allSettled([
      this.ethProxyPrimary?.stop(),
      this.ethProxySecondary?.stop(),
      this.baseProxy?.stop(),
      this.webhookReceiver.stop(),
      this.redis.quit(),
      this.dataSource.isInitialized ? this.dataSource.destroy() : Promise.resolve(),
    ]);
    this.ethAnvil?.kill('SIGTERM');
    this.baseAnvil?.kill('SIGTERM');
    if (this.tempDir.length > 0) {
      rmSync(this.tempDir, { recursive: true, force: true });
    }
  }

  async resetCaseState(): Promise<void> {
    await this.dataSource.query(`
      TRUNCATE TABLE
        webhook_deliveries, events, webhook_endpoints,
        operator_txs, transfers, payments, orders,
        destinations, api_keys, merchant_wallets, merchant_actions, merchants,
        monitor_cursors
      RESTART IDENTITY CASCADE
    `);
    await this.redis.flushdb();
    this.ethProxy.resetFaults();
    this.ethSecondaryProxy.resetFaults();
    this.baseRpcProxy.resetFaults();
    this.webhookReceiver.reset();
    // Ensure automining is re-enabled after crash-recovery tests
    await rawRpc(this.ethRawUrl, 'evm_setAutomine', [true]);
  }

  async deployContract(rpcUrl: string, creationCode: Hex): Promise<Address> {
    const hash = await rawRpc<Hex>(rpcUrl, 'eth_sendTransaction', [
      {
        from: FORK_TEST_ACCOUNTS.operatorAddress,
        data: creationCode,
        gas: '0x989680',
      },
    ]);
    const receipt = await waitForReceipt(rpcUrl, hash);
    if (receipt.status !== '0x1' || receipt.contractAddress === undefined || receipt.contractAddress === null) {
      throw new Error(`Contract deploy failed on ${rpcUrl}`);
    }
    return getAddress(receipt.contractAddress);
  }

  async deployUpgradeableDestinationProxy(initialImpl: Address): Promise<Address> {
    const encodedArgs = encodeAbiParameters([{ type: 'address' }], [initialImpl]);
    const initCode = concatHex([
      TEST_CONTRACTS.UpgradeableDestinationProxy.creationCode,
      encodedArgs,
    ]);
    return this.deployContract(this.ethRawUrl, initCode);
  }

  async mintErc20(rpcUrl: string, token: Address, to: Address, amount: bigint): Promise<TxReceiptInfo> {
    const data = encodeFunctionData({
      abi: TEST_ERC20_ABI,
      functionName: 'mint',
      args: [to, amount],
    });
    const hash = await rawRpc<Hex>(rpcUrl, 'eth_sendTransaction', [
      {
        from: FORK_TEST_ACCOUNTS.operatorAddress,
        to: token,
        data,
        gas: '0x100000',
      },
    ]);
    const rec = await waitForReceipt(rpcUrl, hash);
    if (rec.status !== '0x1') throw new Error(`mint failed on ${token}`);
    return rec;
  }

  async transferErc20(
    rpcUrl: string,
    token: Address,
    from: Address,
    to: Address,
    amount: bigint,
  ): Promise<TxReceiptInfo> {
    const data = encodeFunctionData({
      abi: TEST_ERC20_ABI,
      functionName: 'transfer',
      args: [to, amount],
    });
    const hash = await rawRpc<Hex>(rpcUrl, 'eth_sendTransaction', [
      {
        from,
        to: token,
        data,
        gas: '0x100000',
      },
    ]);
    const rec = await waitForReceipt(rpcUrl, hash);
    if (rec.status !== '0x1') throw new Error(`transfer failed on ${token}`);
    return rec;
  }

  async readErc20Balance(rpcUrl: string, token: Address, holder: Address): Promise<bigint> {
    const data = encodeFunctionData({
      abi: TEST_ERC20_ABI,
      functionName: 'balanceOf',
      args: [holder],
    });
    const out = await rawRpc<Hex>(rpcUrl, 'eth_call', [{ to: token, data }, 'latest']);
    return out === '0x' ? 0n : BigInt(out);
  }

  async readEthBalance(rpcUrl: string, holder: Address): Promise<bigint> {
    const out = await rawRpc<Hex>(rpcUrl, 'eth_getBalance', [holder, 'latest']);
    return BigInt(out);
  }

  async mineEmptyBlocks(rpcUrl: string, count = 1): Promise<bigint> {
    for (let i = 0; i < count; i += 1) {
      await rawRpc(rpcUrl, 'evm_mine', []);
    }
    return BigInt(await rawRpc<Hex>(rpcUrl, 'eth_blockNumber', []));
  }

  async currentBlockNumber(rpcUrl: string): Promise<bigint> {
    return BigInt(await rawRpc<Hex>(rpcUrl, 'eth_blockNumber', []));
  }

  mintPaymentId(params: {
    readonly destination?: Address;
    readonly assetContract?: Address;
    readonly amount?: bigint;
    readonly networkRefHex?: Hex;
  }): { readonly id: string; readonly destination: Address } {
    const scheme = evmSchemeConstants();
    const destination = params.destination ?? FORK_TEST_ACCOUNTS.merchantDestination;
    const nonce = new Uint8Array(16);
    const n = this.nonceCounter;
    this.nonceCounter += 1;
    nonce[0] = (n >>> 24) & 0xff;
    nonce[1] = (n >>> 16) & 0xff;
    nonce[2] = (n >>> 8) & 0xff;
    nonce[3] = n & 0xff;
    nonce[15] = this.profile === 'amsterdam' ? 0xaa : 0x55;

    const terms: Array<{ readonly tag: number; readonly value: Uint8Array }> = [];
    if (params.assetContract !== undefined) {
      terms.push({ tag: CORE_TERM_TAGS.asset, value: hexToBytes(params.assetContract) });
    }
    if (params.amount !== undefined) {
      terms.push({ tag: CORE_TERM_TAGS.amount, value: encodeMinimalUint(params.amount) });
    }

    const id = encodeId({
      family: FAMILY_CODES.eip155,
      scheme: 1,
      networkRef: hexToBytes(params.networkRefHex ?? FORK_CHAIN_PINS.ethereum.networkRefHex),
      anchor: scheme.factoryBytes,
      destination: hexToBytes(destination),
      nonce,
      terms,
    });
    return { id, destination };
  }

  async registerPayment(params: {
    readonly destination?: Address;
    readonly assetContract?: Address;
    readonly amount?: bigint;
    readonly networkRefHex?: Hex;
    readonly attachWebhook?: boolean;
  }): Promise<RegisteredPaymentInfo> {
    const { id, destination } = this.mintPaymentId(params);
    if (params.attachWebhook !== false) {
      this.webhookReceiver.expectPayment(id, destination);
    }

    const res = await request(this.apiServer)
      .post('/v2/payments')
      .send({
        id,
        ...(params.attachWebhook !== false ? { webhook_url: this.webhookReceiver.url } : {}),
        metadata: { suite: 'test-02', profile: this.profile },
      })
      .expect(201);

    const body = res.body as { digest: string; deposit_address: Address; status: string };
    // Clear D-40 checkout activity TTL so test sweeps proceed deterministically without 30m sleep
    await this.redis.del(`zkpay:checkout:active:${body.digest}`);

    return {
      id,
      digest: body.digest,
      depositAddress: getAddress(body.deposit_address),
      destination,
      status: body.status,
    };
  }

  createEthPool(options?: {
    readonly useRangeLogsFallback?: boolean;
    readonly secondaryProvider?: boolean;
  }): RpcProviderPool {
    const baseCaps = {
      trace: this.profile === 'osaka',
      archive: true,
      blockReceipts: options?.useRangeLogsFallback !== true,
      maxLogRange: 10_000,
      maxOrList: 1_000,
    };
    const providers: ProviderEntry[] = [
      {
        name: 'anvil-eth-primary',
        url: this.ethProxy.url,
        capabilities: baseCaps,
      },
    ];
    if (options?.secondaryProvider === true) {
      providers.push({
        name: 'anvil-eth-secondary',
        url: this.ethSecondaryProxy.url,
        capabilities: baseCaps,
      });
    }
    return new RpcProviderPool({ network: FORK_CHAIN_PINS.ethereum.caip2, providers });
  }

  createBasePool(): RpcProviderPool {
    return new RpcProviderPool({
      network: FORK_CHAIN_PINS.base.caip2,
      providers: [
        {
          name: 'anvil-base-primary',
          url: this.baseRpcProxy.url,
          capabilities: {
            trace: false,
            archive: true,
            blockReceipts: true,
            maxLogRange: 10_000,
            maxOrList: 1_000,
          },
        },
      ],
    });
  }

  async createEthMonitor(options: {
    readonly startBlockNumber: bigint;
    readonly useRangeLogsFallback?: boolean;
    readonly secondaryProvider?: boolean;
    readonly holderId?: string;
    readonly pool?: RpcProviderPool;
  }): Promise<{
    readonly worker: BlockFollowerWorker;
    readonly watch: WatchSetManager;
    readonly pool: RpcProviderPool;
  }> {
    const pool =
      options.pool ??
      this.createEthPool({
        ...(options.useRangeLogsFallback !== undefined
          ? { useRangeLogsFallback: options.useRangeLogsFallback }
          : {}),
        ...(options.secondaryProvider !== undefined
          ? { secondaryProvider: options.secondaryProvider }
          : {}),
      });
    const watch = new WatchSetManager({ dataSource: this.dataSource, family: 'eip155' });
    await watch.reload();
    const adapter = new EvmMonitorAdapter({
      network: FORK_CHAIN_PINS.ethereum.caip2,
      pool,
      registry: this.registry.client,
      enableTraces: this.profile === 'osaka',
    });
    const worker = new BlockFollowerWorker({
      adapter,
      dataSource: this.dataSource,
      redis: this.redis,
      watch,
      registry: this.registry.client,
      holderId: options.holderId ?? `test02-eth-${this.profile}`,
      startBlockNumber: options.startBlockNumber,
      reorgWindow: 16,
      maxBlockRetries: 10,
    });
    return { worker, watch, pool };
  }

  async createBaseMonitor(startBlockNumber: bigint): Promise<{
    readonly worker: BlockFollowerWorker;
    readonly watch: WatchSetManager;
    readonly pool: RpcProviderPool;
  }> {
    const pool = this.createBasePool();
    const watch = new WatchSetManager({ dataSource: this.dataSource, family: 'eip155' });
    await watch.reload();
    const adapter = new EvmMonitorAdapter({
      network: FORK_CHAIN_PINS.base.caip2,
      pool,
      registry: this.registry.client,
      enableTraces: false,
    });
    const worker = new BlockFollowerWorker({
      adapter,
      dataSource: this.dataSource,
      redis: this.redis,
      watch,
      registry: this.registry.client,
      holderId: `test02-base-${this.profile}`,
      startBlockNumber,
      reorgWindow: 16,
    });
    return { worker, watch, pool };
  }

  createEthSweeper(pool?: RpcProviderPool): EvmSweepExecutor {
    const effectivePool = pool ?? this.createEthPool();
    return new EvmSweepExecutor({
      dataSource: this.dataSource,
      redis: this.redis,
      pool: effectivePool,
      registry: this.registry.client,
      signingService: this.signingService,
      config: {
        network: FORK_CHAIN_PINS.ethereum.caip2,
        maxFeePerGasWei: 500_000_000_000n,
        priorityFeeFloorWei: 1_000_000n,
        priorityFeeCapWei: 50_000_000_000n,
        bumpAfterMs: 30_000,
        broadcastProviders: effectivePool.providers.filter(({ url }) => url === this.ethProxy.url),
      },
    });
  }

  async flushRelay(): Promise<void> {
    await this.relay.fanOutEvents();
  }
}
