import { RegistryProvider } from '@app/chain';
import { PaymentEntity, createAppDataSource } from '@app/db';
import type { StructuredLogger } from '@app/domain';
import { generateKeyPairSigner } from '@solana/kit';
import {
  CORE_TERM_TAGS,
  FAMILY_CODES,
  decodeId,
  digest as computeDigest,
  encodeId,
  paymentRef,
} from '@zkpay/core';
import { schemeConstants as evmSchemeConstants } from '@zkpay/family-evm';
import { decodeSolanaPubkeyRaw, encodeSolanaAssetTerm } from '@zkpay/family-solana';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { vi } from 'vitest';
import type { FamilyAdapter } from '../apps/monitor/src/families/adapter.js';
import { EvmMonitorAdapter } from '../apps/monitor/src/families/evm.js';
import { SolanaMonitorAdapter } from '../apps/monitor/src/families/solana.js';
import { WatchSetManager } from '../apps/monitor/src/store.js';
import {
  BlockFollowerWorker,
  type BlockFollowerWorkerOptions,
} from '../apps/monitor/src/worker.js';
import type { WatchedAsset } from './dense-chain.js';
import type { EvmNode } from './evm-node.js';
import type { SolanaChain } from './solana/solana-chain.js';
import { SolanaVm, type Mint, type ZkpayDeposit } from './solana/solana-vm.js';

export const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';

export const SOLANA = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const SOLANA_USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
export const BASE = 'eip155:8453';
const BASE_USDC = '833589fcd6edb6e08f4c7c32d4f71b54bda02913';

export interface TransferRow {
  readonly direction: string;
  readonly amount: string;
  readonly status: string;
  readonly block: string;
}

/** Runs the real follower on real Postgres and Valkey, with a payment of 2,000,000 to watch. */
export class MonitorHarness {
  readonly logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string, fields: object) => this.warned.push({ message, fields }),
    error: () => undefined,
    child: () => this.logger,
  } as unknown as StructuredLogger;
  private warned: { readonly message: string; readonly fields: object }[] = [];

  private constructor(
    readonly dataSource: DataSource,
    readonly redis: Redis,
    readonly vm: SolanaVm,
    private readonly registry: RegistryProvider,
    private readonly programId: string,
  ) {}

  static async create(): Promise<MonitorHarness> {
    const registry = new RegistryProvider({ nodeEnv: 'test' });
    const programId = registry.client.getSchemeDeployment(SOLANA, 'solana/1')?.anchor ?? '';
    const dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations();
    const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
    return new MonitorHarness(
      dataSource,
      redis,
      await SolanaVm.create(programId),
      registry,
      programId,
    );
  }

  /** Also stops `performance.now`, so that a pass gets as far on a slow machine as on a fast one. */
  async reset(): Promise<void> {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    await this.dataSource.query(
      'TRUNCATE events, transfers, operator_txs, payments, monitor_cursors RESTART IDENTITY CASCADE',
    );
    await this.redis.flushdb();
    this.warned = [];
  }

  async close(): Promise<void> {
    await this.redis.quit();
    await this.dataSource.destroy();
  }

  /** Installs the USDC mint of the registry in the VM. */
  createSolanaUsdc(): Mint {
    return this.vm.createMintAt(SOLANA_USDC);
  }

  /** Asks for SOL unless `mint` names a token. */
  async createSolanaPayment(mint?: Mint): Promise<ZkpayDeposit> {
    const destination = (await generateKeyPairSigner()).address;
    const destinationBytes = decodeSolanaPubkeyRaw(destination);
    const payload = this.encodePayload(SOLANA, {
      family: FAMILY_CODES.solana,
      anchor: decodeSolanaPubkeyRaw(this.programId),
      destination: destinationBytes,
      terms:
        mint === undefined
          ? []
          : [{ tag: CORE_TERM_TAGS.asset, value: encodeSolanaAssetTerm('token', mint.address) }],
    });
    const deposit = this.vm.deposit(destination, computeDigest(payload));
    await this.savePayment(payload, {
      family: 'solana',
      network: SOLANA,
      asset: mint === undefined ? `${SOLANA}/slip44:501` : `${SOLANA}/token:${mint.address}`,
      destinationCaip10: `${SOLANA}:${destination}`,
      depositBytes: Buffer.from(decodeSolanaPubkeyRaw(deposit.address)),
      depositAddress: deposit.address,
      watchAddress: deposit.address,
    });
    return deposit;
  }

  /** Payments for different deposits need a different `depositByte`. */
  async createBasePayment(depositByte = 0x33): Promise<WatchedAsset> {
    const depositBytes = Buffer.alloc(20, depositByte);
    const deposit = `0x${depositBytes.toString('hex')}`;
    const destination = Buffer.alloc(20, depositByte + 1);
    const asset = `${BASE}/erc20:0x${BASE_USDC}`;
    const payload = this.encodePayload(BASE, {
      family: FAMILY_CODES.eip155,
      anchor: evmSchemeConstants().factoryBytes,
      destination,
      terms: [{ tag: CORE_TERM_TAGS.asset, value: Buffer.from(BASE_USDC, 'hex') }],
    });
    await this.savePayment(payload, {
      family: 'eip155',
      network: BASE,
      asset,
      destinationCaip10: `${BASE}:0x${destination.toString('hex')}`,
      depositBytes,
      depositAddress: deposit,
      watchAddress: deposit,
    });
    return { asset, deposit, depositBytes };
  }

  async loadWatchSet(adapter: FamilyAdapter): Promise<WatchSetManager> {
    const watch = new WatchSetManager({
      dataSource: this.dataSource,
      family: adapter.family,
      networkFilter: adapter.network,
    });
    await watch.reload();
    return watch;
  }

  async startWorker(
    adapter: FamilyAdapter,
    options: Partial<BlockFollowerWorkerOptions> = {},
  ): Promise<BlockFollowerWorker> {
    return new BlockFollowerWorker({
      adapter,
      dataSource: this.dataSource,
      redis: this.redis,
      watch: await this.loadWatchSet(adapter),
      registry: this.registry.client,
      holderId: 'recovery-test',
      startBlockNumber: 100n,
      useLiveStream: false,
      maxBlockRetries: 2,
      logger: this.logger,
      ...options,
    });
  }

  solanaAdapter(chain: SolanaChain, pool = chain.pool()): SolanaMonitorAdapter {
    return new SolanaMonitorAdapter({ network: SOLANA, pool, registry: this.registry.client });
  }

  evmAdapter(node: EvmNode, pool = node.pool(), traceWaitMs = 30): EvmMonitorAdapter {
    return new EvmMonitorAdapter({
      network: BASE,
      pool,
      registry: this.registry.client,
      enableTraces: node.servesTraces,
      traceWaitMs,
      logger: this.logger,
    });
  }

  /** Copies what the monitor keeps in Valkey and returns how to fall back to it. */
  async copyValkey(): Promise<() => Promise<void>> {
    const { redis } = this;
    const keys = await redis.keys('zkpay:monitor:*');
    const values = await Promise.all(keys.map((key) => redis.dumpBuffer(key)));
    return async () => {
      await redis.flushdb();
      await Promise.all(keys.map((key, i) => redis.restore(key, 0, values[i] ?? Buffer.alloc(0))));
    };
  }

  /** Leaves the cursor as an image does that keeps its own one in Valkey. */
  async moveCursorWithOlderImage(
    network: string,
    { tip, final }: { readonly tip?: number; readonly final?: number },
  ): Promise<void> {
    await this.dataSource.query(
      `UPDATE monitor_cursors
       SET tip_block = COALESCE($2, tip_block),
           tip_hash = CASE WHEN $2 IS NULL THEN tip_hash ELSE '' END,
           final_block = COALESCE($3, final_block)
       WHERE network = $1`,
      [network, tip, final],
    );
  }

  warnings(message: string): object[] {
    return this.warned.filter((logged) => logged.message === message).map(({ fields }) => fields);
  }

  /** The heights that `monitor_block_skipped` named, like `101-103`. */
  skippedBlocks(): string[] {
    return this.warnings('monitor_block_skipped').map((fields) => {
      const { from_block, to_block } = fields as { from_block: string; to_block: string };
      return `${from_block}-${to_block}`;
    });
  }

  transfers(): Promise<TransferRow[]> {
    return this.dataSource.query(
      'SELECT direction, amount::text, status, block_number::text AS block FROM transfers ORDER BY id',
    );
  }

  async payment(): Promise<object | undefined> {
    const [row] = await this.dataSource.query<object[]>(
      'SELECT status, settlement_status AS settlement FROM payments',
    );
    return row;
  }

  private encodePayload(
    network: string,
    fields: {
      readonly family: number;
      readonly anchor: Uint8Array;
      readonly destination: Uint8Array;
      readonly terms: { readonly tag: number; readonly value: Uint8Array }[];
    },
  ): Uint8Array {
    const networkRef = this.registry.client.getNetwork(network)?.networkRef ?? '';
    const hex = networkRef.replace(/^0x/, '');
    const id = encodeId({
      ...fields,
      scheme: 1,
      networkRef: Buffer.from(hex.padStart(hex.length + (hex.length % 2), '0'), 'hex'),
      nonce: new Uint8Array(16).fill(1),
    });
    return decodeId(id).payload;
  }

  private async savePayment(
    payload: Uint8Array,
    columns: Pick<
      PaymentEntity,
      | 'family'
      | 'network'
      | 'asset'
      | 'destinationCaip10'
      | 'depositBytes'
      | 'depositAddress'
      | 'watchAddress'
    >,
  ): Promise<void> {
    const { fields } = decodeId(encodeId(payload));
    const digest = Buffer.from(computeDigest(payload));
    await this.dataSource.getRepository(PaymentEntity).save({
      ...columns,
      digest,
      idBytes: Buffer.from(payload),
      format: 2,
      scheme: 1,
      networkRef: Buffer.from(fields.networkRef),
      anchor: Buffer.from(fields.anchor),
      destination: Buffer.from(fields.destination),
      nonce: Buffer.from(fields.nonce),
      terms: Buffer.alloc(0),
      amount: '2000000',
      quoteExpiry: null,
      ref: paymentRef(digest).replace(/-/g, ''),
      kind: 'single',
      livemode: true,
      merchantId: null,
      registeredVia: 'anonymous',
    });
  }
}

export async function step(worker: BlockFollowerWorker, count = 1): Promise<void> {
  for (let i = 0; i < count; i += 1) await worker.stepOnce();
}
