import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  RegistryProvider,
  RpcProviderPool,
  normalizeSuiCheckpointProto,
  type SuiCheckpointClient,
  type SuiNormalizedCheckpoint,
} from '@app/chain';
import {
  PaymentEntity,
  TransferEntity,
  createAppDataSource,
  getMonitorRingBlock,
} from '@app/db';
import { GrpcTypes } from '@mysten/sui/grpc';
import {
  CORE_TERM_TAGS,
  FAMILY_CODES,
  decodeId,
  digest as computeDigest,
  encodeId,
  paymentRef,
} from '@zkpay/core';
import { schemeConstants as evmSchemeConstants } from '@zkpay/family-evm';
import { formatSolanaAddress, parseSolanaAddress } from '@zkpay/family-solana';
import { createRegistryClient, getSnapshot, type Snapshot } from '@zkpay/registry';
import { Redis } from 'ioredis';
import { encodeAbiParameters, parseAbiItem, toEventSelector } from 'viem';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ScalableBloomFilter } from './bloom.js';
import {
  buildEvmLogSource,
  buildEvmNativeTxSource,
  buildEvmTraceSource,
  buildSolanaDeltaSource,
  buildSuiBalanceSource,
  type BlockHeader,
  type BlockRef,
  type CandidateTransfer,
  type FamilyAdapter,
  type SweepFact,
} from './families/adapter.js';
import { EvmMonitorAdapter } from './families/evm.js';
import { SolanaMonitorAdapter } from './families/solana.js';
import { SuiMonitorAdapter, encodeSuiCoinCaip19 } from './families/sui.js';
import { WatchSetManager } from './store.js';
import { BlockFollowerWorker } from './worker.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const DEST_ADDR = '0x1111111111111111111111111111111111111111';
const DEPOSIT_ADDR = '0x3333333333333333333333333333333333333333';
const PREFUND_SENDER = 'eip155:8453:0x9999999999999999999999999999999999999999';

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.replace(/^0x/i, ''), 'hex'));
}

function encodeU64Le(value: bigint): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(value, 0);
  return buf;
}

function formatSolanaSweptLog(params: {
  readonly mintBytes: Uint8Array;
  readonly digestBytes: Uint8Array;
  readonly destBytes: Uint8Array;
  readonly merchantAmount: bigint;
  readonly fee: bigint;
  readonly feeTo: 0 | 1;
}): string {
  const parts = [
    Buffer.from('zkpay.swept', 'utf8'),
    Buffer.from([1]),
    Buffer.from(params.mintBytes),
    Buffer.from(params.digestBytes),
    Buffer.from(params.destBytes),
    encodeU64Le(params.merchantAmount),
    encodeU64Le(params.fee),
    Buffer.from([params.feeTo]),
  ];
  return `Program data: ${parts.map((p) => p.toString('base64')).join(' ')}`;
}

function formatSolanaDeferredLog(params: {
  readonly mintBytes: Uint8Array;
  readonly digestBytes: Uint8Array;
  readonly destBytes: Uint8Array;
  readonly amountHeld: bigint;
  readonly reasonCode: 1 | 2 | 3;
}): string {
  const parts = [
    Buffer.from('zkpay.deferred', 'utf8'),
    Buffer.from([1]),
    Buffer.from(params.mintBytes),
    Buffer.from(params.digestBytes),
    Buffer.from(params.destBytes),
    encodeU64Le(params.amountHeld),
    Buffer.from([params.reasonCode]),
  ];
  return `Program data: ${parts.map((p) => p.toString('base64')).join(' ')}`;
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function decodeWsClientFrame(buf: Buffer): string | null {
  if (buf.length < 6) return null;
  const opcode = (buf[0] ?? 0) & 0x0f;
  if (opcode !== 0x01) return null;
  const secondByte = buf[1] ?? 0;
  const masked = (secondByte & 0x80) !== 0;
  let len = secondByte & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 8) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 14) return null;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  if (!masked || len === 0 || buf.length < offset + 4 + len) return null;
  const mask = buf.subarray(offset, offset + 4);
  const data = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) {
    data[i] = (buf[offset + 4 + i] ?? 0) ^ (mask[i % 4] ?? 0);
  }
  return data.toString('utf8');
}

async function startMockWsServer(
  onMessage: (text: string, send: (msg: string) => void, close: () => void) => void,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const sockets = new Set<Duplex>();
  const server: Server = createServer();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
    const rawKey = req.headers['sec-websocket-key'];
    const key = typeof rawKey === 'string' ? rawKey : '';
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );
    socket.on('data', (chunk: Buffer) => {
      const decoded = decodeWsClientFrame(chunk);
      if (decoded !== null) {
        onMessage(
          decoded,
          (reply) => {
            if (!socket.destroyed) socket.write(encodeWsTextFrame(reply));
          },
          () => {
            socket.end();
          },
        );
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  return {
    url: `ws://127.0.0.1:${String(port)}`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

interface FakeBlock {
  readonly header: BlockHeader;
  readonly transfers: readonly CandidateTransfer[];
  readonly sweepFacts: readonly SweepFact[];
}

class ScriptedChainAdapter implements FamilyAdapter {
  readonly family = 'eip155';
  readonly network: string;
  readonly mode = 'block_follower' as const;

  blocks = new Map<bigint, FakeBlock | null>();
  tipHeight = 0n;
  finalHeight = 0n;

  constructor(network: string) {
    this.network = network;
  }

  tip(): Promise<BlockRef> {
    const b = this.blocks.get(this.tipHeight);
    return Promise.resolve({
      number: this.tipHeight,
      hash: b?.header.hash ?? `0x${this.tipHeight.toString(16).padStart(64, '0')}`,
    });
  }

  finalHead(): Promise<BlockRef> {
    const b = this.blocks.get(this.finalHeight);
    return Promise.resolve({
      number: this.finalHeight,
      hash: b?.header.hash ?? `0x${this.finalHeight.toString(16).padStart(64, '0')}`,
    });
  }

  block(ref: bigint | BlockRef): Promise<BlockHeader | null> {
    const h = typeof ref === 'bigint' ? ref : ref.number;
    const entry = this.blocks.get(h);
    return Promise.resolve(entry?.header ?? null);
  }

  scan(header: BlockHeader): Promise<CandidateTransfer[]> {
    const entry = this.blocks.get(header.number);
    return Promise.resolve([...(entry?.transfers ?? [])]);
  }

  sweepFacts(header: BlockHeader): Promise<SweepFact[]> {
    const entry = this.blocks.get(header.number);
    return Promise.resolve([...(entry?.sweepFacts ?? [])]);
  }
}

describe('apps/monitor framework, matcher, reorgs, fenced leases & SWP-05 ledger (MON-01, MON-02)', () => {
  let dataSource: DataSource;
  let redis: Redis;
  let registry: RegistryProvider;
  let paymentDigest: Buffer;
  let watch: WatchSetManager;

  beforeAll(async () => {
    dataSource = createAppDataSource(DATABASE_URL);
    redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
    await dataSource.initialize();
    await dataSource.runMigrations();
    await dataSource.query(`
      TRUNCATE TABLE
        webhook_deliveries, events, webhook_endpoints,
        operator_txs, transfers, payments, orders,
        destinations, api_keys, merchant_wallets, merchant_actions, merchants,
        monitor_cursors
      RESTART IDENTITY CASCADE
    `);
    await redis.flushdb();

    registry = new RegistryProvider({ nodeEnv: 'test' });

    const idText = encodeId({
      family: FAMILY_CODES.eip155,
      scheme: 1,
      networkRef: hexToBytes('0x2105'),
      anchor: evmSchemeConstants().factoryBytes,
      destination: hexToBytes(DEST_ADDR),
      nonce: new Uint8Array(16).fill(0x42),
      terms: [
        { tag: CORE_TERM_TAGS.asset, value: hexToBytes(BASE_USDC) },
        { tag: CORE_TERM_TAGS.amount, value: hexToBytes('0x05f5e100') }, // 100_000_000 (100 USDC)
      ],
    });
    const decoded = decodeId(idText);
    paymentDigest = Buffer.from(computeDigest(decoded.payload));

    await dataSource.getRepository(PaymentEntity).save({
      digest: paymentDigest,
      idBytes: Buffer.from(decoded.payload),
      format: 2,
      family: 'eip155',
      scheme: 1,
      networkRef: Buffer.from(decoded.fields.networkRef),
      network: 'eip155:8453',
      anchor: Buffer.from(decoded.fields.anchor),
      destination: Buffer.from(decoded.fields.destination),
      destinationCaip10: `eip155:8453:${DEST_ADDR}`,
      nonce: Buffer.from(decoded.fields.nonce),
      terms: Buffer.alloc(0),
      asset: `eip155:8453/erc20:${BASE_USDC}`,
      amount: '100000000',
      quoteExpiry: null,
      depositBytes: Buffer.from(hexToBytes(DEPOSIT_ADDR)),
      depositAddress: DEPOSIT_ADDR,
      watchAddress: DEPOSIT_ADDR.toLowerCase(),
      ref: paymentRef(paymentDigest).replace(/-/g, ''),
      kind: 'single',
      livemode: true,
      merchantId: null,
      registeredVia: 'anonymous',
      registrantIpHash: Buffer.alloc(32, 1),
      toleranceBps: 0,
      sweepThreshold: '100000',
      metadata: {},
      merchantReference: null,
      redirectUrl: null,
    });

    watch = new WatchSetManager({ dataSource, family: 'eip155' });
    await watch.reload();
  });

  afterAll(async () => {
    const tasks: Array<Promise<unknown>> = [redis.quit()];
    if (dataSource.isInitialized) {
      tasks.push(dataSource.destroy());
    }
    await Promise.allSettled(tasks);
  });

  it('MON-02: freezes canonical source keys per launch family', () => {
    expect(buildEvmLogSource(3)).toBe('log:3');
    expect(buildEvmNativeTxSource()).toBe('tx');
    expect(buildEvmTraceSource([0, 2, 1])).toBe('trace:0.2.1');
    expect(buildSolanaDeltaSource('9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin')).toBe(
      'delta:9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin',
    );
    expect(buildSuiBalanceSource('0xABCD', '0x2::sui::SUI')).toBe('bal:0xabcd:0x2::sui::SUI');
  });

  it('MON-01/02 & SWP-05: handles null blocks, 3-block reorg + transfer revival, matcher quarantine/prefund/reverted, fenced dual workers, finalized settlements, and deep-reorg halt', async () => {
    const adapter = new ScriptedChainAdapter('eip155:8453');
    const mkHash = (label: string): string =>
      `0x${Buffer.from(label).toString('hex').padEnd(64, '0').slice(0, 64)}`;

    const h1 = mkHash('blk1');
    const h2a = mkHash('blk2a');
    const h3a = mkHash('blk3a');
    const h4a = mkHash('blk4a');

    const txPay = `0x${'aa'.repeat(32)}`;
    const txReverted = `0x${'bb'.repeat(32)}`;
    const txUnknown = `0x${'cc'.repeat(32)}`;
    const txPrefund = `0x${'dd'.repeat(32)}`;

    adapter.blocks.set(1n, {
      header: { number: 1n, hash: h1, parentHash: mkHash('blk0'), time: new Date('2026-12-20T00:00:01Z') },
      transfers: [
        // Reverted candidate -> must be discarded completely
        {
          network: 'eip155:8453',
          txHash: txReverted,
          source: 'log:0',
          blockNumber: 1n,
          blockHash: h1,
          blockTime: new Date('2026-12-20T00:00:01Z'),
          deposit: DEPOSIT_ADDR,
          depositBytes: hexToBytes(DEPOSIT_ADDR),
          asset: `eip155:8453/erc20:${BASE_USDC}`,
          amount: 100_000_000n,
          succeeded: false,
          internal: false,
          method: 'log',
        },
        // Non-registry token -> quarantined with `unknown_asset` & `digest = null`
        {
          network: 'eip155:8453',
          txHash: txUnknown,
          source: 'log:1',
          blockNumber: 1n,
          blockHash: h1,
          blockTime: new Date('2026-12-20T00:00:01Z'),
          deposit: DEPOSIT_ADDR,
          depositBytes: hexToBytes(DEPOSIT_ADDR),
          asset: 'eip155:8453/erc20:0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
          amount: 50_000_000n,
          succeeded: true,
          internal: false,
          method: 'log',
        },
        // Pre-fund sender -> `role = 'prefund'`, never counts toward payment
        {
          network: 'eip155:8453',
          txHash: txPrefund,
          source: 'tx',
          blockNumber: 1n,
          blockHash: h1,
          blockTime: new Date('2026-12-20T00:00:01Z'),
          deposit: DEPOSIT_ADDR,
          depositBytes: hexToBytes(DEPOSIT_ADDR),
          from: PREFUND_SENDER,
          asset: 'eip155:8453/slip44:60',
          amount: 1_000_000n,
          succeeded: true,
          internal: false,
          method: 'tx',
        },
      ],
      sweepFacts: [],
    });

    // Block 2a carries the real 100 USDC transfer; block 3a is temporarily null (simulating RPC lag)
    adapter.blocks.set(2n, {
      header: { number: 2n, hash: h2a, parentHash: h1, time: new Date('2026-12-20T00:00:02Z') },
      transfers: [
        {
          network: 'eip155:8453',
          txHash: txPay,
          source: 'log:2',
          blockNumber: 2n,
          blockHash: h2a,
          blockTime: new Date('2026-12-20T00:00:02Z'),
          deposit: DEPOSIT_ADDR,
          depositBytes: hexToBytes(DEPOSIT_ADDR),
          asset: `eip155:8453/erc20:${BASE_USDC}`,
          amount: 100_000_000n,
          succeeded: true,
          internal: false,
          method: 'log',
        },
      ],
      sweepFacts: [],
    });
    adapter.blocks.set(3n, null);
    adapter.tipHeight = 3n;
    adapter.finalHeight = 1n;

    const worker1 = new BlockFollowerWorker({
      adapter,
      dataSource,
      redis,
      watch,
      registry: registry.client,
      holderId: 'mon-1',
      reorgWindow: 3,
      startBlockNumber: 1n,
      prefundSenders: new Set([PREFUND_SENDER.toLowerCase()]),
    });

    // Second worker started on SAME network must NOT steal the live Redis lease (`MON-01`)
    const worker2 = new BlockFollowerWorker({
      adapter,
      dataSource,
      redis,
      watch,
      registry: registry.client,
      holderId: 'mon-2',
      reorgWindow: 3,
      startBlockNumber: 1n,
    });

    const step1 = await worker1.stepOnce();
    expect(step1.advanced).toBe(2); // stopped before null block 3
    expect(worker1.metrics.nullBlockRetries).toBe(1);

    const stepW2 = await worker2.stepOnce();
    expect(stepW2.advanced).toBe(0); // fenced out by worker1's live lease!

    // Verify matcher outcomes: reverted discarded, unknown quarantined (`digest = null`), prefund tagged
    const allTransfers = await dataSource.getRepository(TransferEntity).find();
    expect(allTransfers.some((t) => t.txHash === txReverted)).toBe(false);
    const unknownRow = allTransfers.find((t) => t.txHash === txUnknown);
    expect(unknownRow?.match).toBe('unknown_asset');
    expect(unknownRow?.digest).toBeNull();
    const prefundRow = allTransfers.find((t) => t.txHash === txPrefund);
    expect(prefundRow?.role).toBe('prefund');

    // Fill blocks 3a and 4a on branch A
    adapter.blocks.set(3n, {
      header: { number: 3n, hash: h3a, parentHash: h2a, time: new Date('2026-12-20T00:00:03Z') },
      transfers: [],
      sweepFacts: [],
    });
    adapter.blocks.set(4n, {
      header: { number: 4n, hash: h4a, parentHash: h3a, time: new Date('2026-12-20T00:00:04Z') },
      transfers: [],
      sweepFacts: [],
    });
    adapter.tipHeight = 4n;
    await worker1.stepOnce();

    // Now trigger a 3-block reorg replacing 2a, 3a, 4a with 2b, 3b, 4b, 5b (reviving `txPay` in 3b!)
    const h2b = mkHash('blk2b');
    const h3b = mkHash('blk3b');
    const h4b = mkHash('blk4b');
    const h5b = mkHash('blk5b');
    const txSweep = `0x${'ee'.repeat(32)}`;

    adapter.blocks.set(2n, {
      header: { number: 2n, hash: h2b, parentHash: h1, time: new Date('2026-12-20T00:00:02Z') },
      transfers: [],
      sweepFacts: [],
    });
    adapter.blocks.set(3n, {
      header: { number: 3n, hash: h3b, parentHash: h2b, time: new Date('2026-12-20T00:00:03Z') },
      transfers: [
        {
          network: 'eip155:8453',
          txHash: txPay,
          source: 'log:2',
          blockNumber: 3n,
          blockHash: h3b,
          blockTime: new Date('2026-12-20T00:00:03Z'),
          deposit: DEPOSIT_ADDR,
          depositBytes: hexToBytes(DEPOSIT_ADDR),
          asset: `eip155:8453/erc20:${BASE_USDC}`,
          amount: 100_000_000n,
          succeeded: true,
          internal: false,
          method: 'log',
        },
      ],
      sweepFacts: [],
    });
    adapter.blocks.set(4n, {
      header: { number: 4n, hash: h4b, parentHash: h3b, time: new Date('2026-12-20T00:00:04Z') },
      transfers: [],
      sweepFacts: [
        {
          network: 'eip155:8453',
          txHash: txSweep,
          source: 'log:0',
          blockNumber: 4n,
          blockHash: h4b,
          blockTime: new Date('2026-12-20T00:00:04Z'),
          deposit: DEPOSIT_ADDR,
          depositBytes: hexToBytes(DEPOSIT_ADDR),
          asset: `eip155:8453/erc20:${BASE_USDC}`,
          kind: 'swept',
          merchantAmount: 99_500_000n,
          feeAmount: 500_000n,
          feeTo: 'treasury',
          sweptBy: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
        },
      ],
    });
    adapter.blocks.set(5n, {
      header: { number: 5n, hash: h5b, parentHash: h4b, time: new Date('2026-12-20T00:00:05Z') },
      transfers: [],
      sweepFacts: [],
    });
    adapter.tipHeight = 5n;
    adapter.finalHeight = 4n;

    await worker1.stepOnce();
    expect(worker1.metrics.reorgCount).toBe(1);

    // Revived transfer sits on h3b as `confirmed` (single row, never duplicated!)
    const payRows = await dataSource
      .getRepository(TransferEntity)
      .findBy({ network: 'eip155:8453', txHash: txPay });
    expect(payRows).toHaveLength(1);
    expect(payRows[0]?.blockHash).toBe(h3b);
    expect(payRows[0]?.status).toBe('confirmed');

    // Finalized SweepFact promoted unified `transfers (direction='sweep', status='confirmed')` & moved payment to `paid` + `forwarded`!
    const settlements = await dataSource.getRepository(TransferEntity).find({
      where: { direction: 'sweep', status: 'confirmed' },
    });
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.amount).toBe('99500000');
    expect(settlements[0]?.feeAmount).toBe('500000');

    const refreshedPayment = await dataSource
      .getRepository(PaymentEntity)
      .findOneByOrFail({ digest: paymentDigest });
    expect(refreshedPayment.status).toBe('paid');
    expect(refreshedPayment.settlementStatus).toBe('forwarded');

    // Now simulate a reorg deeper than `reorgWindow` (and below `finalHeight = 4n`) -> worker MUST halt!
    adapter.blocks.set(6n, {
      header: { number: 6n, hash: mkHash('blk6c'), parentHash: mkHash('blk5c'), time: new Date('2026-12-20T00:00:06Z') },
      transfers: [],
      sweepFacts: [],
    });
    adapter.blocks.set(5n, {
      header: { number: 5n, hash: mkHash('blk5c'), parentHash: mkHash('blk4c'), time: new Date('2026-12-20T00:00:05Z') },
      transfers: [],
      sweepFacts: [],
    });
    adapter.blocks.set(4n, {
      header: { number: 4n, hash: mkHash('blk4c'), parentHash: mkHash('blk3c'), time: new Date('2026-12-20T00:00:04Z') },
      transfers: [],
      sweepFacts: [],
    });
    adapter.tipHeight = 6n;

    await worker1.stepOnce();
    expect(worker1.isHalted).toBe(true);
    expect(worker1.metrics.reorgTooDeep).toBe(true);

    await worker1.stop();
    await worker2.stop();
  });

  it('scales WatchSet to 1,000,000+ addresses in <5 MB RAM with 0% false negatives and supports LRU eviction + incremental addByDigest', async () => {
    // 1. 1,000,000-address ScalableBloomFilter scale & accuracy verification
    const bloom = new ScalableBloomFilter(65_536);
    const total = 1_000_000;
    for (let i = 0; i < total; i += 1) {
      bloom.add(`0x${i.toString(16).padStart(40, '0')}`);
    }
    expect(bloom.size).toBe(total);
    // ~2-4 MB across geometric slices (orders of magnitude smaller than ~800 MB JS object maps)
    expect(bloom.byteLength).toBeLessThan(5 * 1024 * 1024);

    // Zero false negatives across 10,000 sampled inserted addresses
    for (let i = 0; i < total; i += 100) {
      expect(bloom.mightContain(`0x${i.toString(16).padStart(40, '0')}`)).toBe(true);
    }

    // False positive rate stays well under 0.5% across 20,000 non-inserted addresses
    let falsePositives = 0;
    for (let i = 0; i < 20_000; i += 1) {
      if (bloom.mightContain(`0xff${i.toString(16).padStart(38, '0')}`)) {
        falsePositives += 1;
      }
    }
    expect(falsePositives / 20_000).toBeLessThan(0.005);

    // 2. Bounded LRU eviction + indexed Postgres fallback + incremental `addByDigest`
    const tinyWatch = new WatchSetManager({
      dataSource,
      family: 'eip155',
      lruCapacity: 16,
    });
    await tinyWatch.reload();

    // Insert 20 additional payments so LRU (16) evicts older entries
    const insertedDeposits: string[] = [];
    let lastDigestHex = '';
    for (let i = 1; i <= 20; i += 1) {
      const nonce = new Uint8Array(16);
      nonce[0] = i;
      nonce[1] = 0x99;
      const idText = encodeId({
        family: FAMILY_CODES.eip155,
        scheme: 1,
        networkRef: hexToBytes('0x2105'),
        anchor: evmSchemeConstants().factoryBytes,
        destination: hexToBytes(DEST_ADDR),
        nonce,
        terms: [{ tag: CORE_TERM_TAGS.asset, value: hexToBytes(BASE_USDC) }],
      });
      const decoded = decodeId(idText);
      const dig = Buffer.from(computeDigest(decoded.payload));
      const depAddr = `0x${(0xaa0000 + i).toString(16).padStart(40, '0')}`;
      insertedDeposits.push(depAddr);
      lastDigestHex = dig.toString('hex');

      await dataSource.getRepository(PaymentEntity).save({
        digest: dig,
        idBytes: Buffer.from(decoded.payload),
        format: 2,
        family: 'eip155',
        scheme: 1,
        networkRef: Buffer.from(decoded.fields.networkRef),
        network: 'eip155:8453',
        anchor: Buffer.from(decoded.fields.anchor),
        destination: Buffer.from(decoded.fields.destination),
        destinationCaip10: `eip155:8453:${DEST_ADDR}`,
        nonce: Buffer.from(decoded.fields.nonce),
        terms: Buffer.alloc(0),
        asset: `eip155:8453/erc20:${BASE_USDC}`,
        amount: null,
        quoteExpiry: null,
        depositBytes: Buffer.from(hexToBytes(depAddr)),
        depositAddress: depAddr,
        watchAddress: depAddr.toLowerCase(),
        ref: paymentRef(dig).replace(/-/g, ''),
        kind: 'single',
        livemode: true,
        merchantId: null,
        registeredVia: 'anonymous',
      });
    }

    // Incremental `addByDigest` adds the newest payment without a full-table reload
    await tinyWatch.addByDigest(lastDigestHex);
    const newestDep = insertedDeposits[insertedDeposits.length - 1];
    expect(newestDep).toBeDefined();
    expect(tinyWatch.mayContain(newestDep ?? '')).toBe(true);

    // Reload all 21 payments into Bloom (with LRU=16) and prove evicted first deposit still resolves via PG index
    await tinyWatch.reload();
    const evictedDep = insertedDeposits[0];
    expect(evictedDep).toBeDefined();
    expect(tinyWatch.mayContain(evictedDep ?? '')).toBe(true);
    const resolved = await tinyWatch.resolve(evictedDep ?? '');
    expect(resolved?.deposit.toLowerCase()).toBe(evictedDep?.toLowerCase());
    expect(await tinyWatch.resolve('0x000000000000000000000000000000000000dead')).toBeUndefined();
  });

  it('distinguishes provider outage (never skips!) from poison-pill block (gives up after bounded retries and moves on)', async () => {
    const adapter = new ScriptedChainAdapter('eip155:10');
    const mkHash = (label: string): string =>
      `0x${Buffer.from(label).toString('hex').padEnd(64, '0').slice(0, 64)}`;

    adapter.blocks.set(1n, {
      header: { number: 1n, hash: mkHash('op1'), parentHash: mkHash('op0'), time: new Date('2026-12-20T00:00:01Z') },
      transfers: [],
      sweepFacts: [],
    });
    // Outage simulation: BOTH blocks 2 and 3 are unreadable for 4 ticks (`maxBlockRetries: 3`)
    adapter.blocks.set(2n, null);
    adapter.blocks.set(3n, null);
    adapter.tipHeight = 4n;
    adapter.finalHeight = 1n;

    const worker = new BlockFollowerWorker({
      adapter,
      dataSource,
      redis,
      watch,
      registry: registry.client,
      holderId: 'mon-poison',
      maxBlockRetries: 3,
      startBlockNumber: 1n,
    });

    await worker.stepOnce(); // ingests block 1, fails on 2 (attempt 1)
    await worker.stepOnce(); // fails on 2 (attempt 2)
    await worker.stepOnce(); // fails on 2 (attempt 3 -> probes 3 -> 3 ALSO null -> OUTAGE! MUST NOT SKIP!)
    await worker.stepOnce(); // still outage -> MUST NOT SKIP!

    expect(worker.metrics.blocksIngested).toBe(1);
    expect(worker.metrics.blocksFailed).toBe(0);

    // Outage ends: blocks 2 & 3 recover, while block 4 is a true poison pill and block 5 IS healthy!
    adapter.blocks.set(2n, {
      header: { number: 2n, hash: mkHash('op2'), parentHash: mkHash('op1'), time: new Date('2026-12-20T00:00:02Z') },
      transfers: [],
      sweepFacts: [],
    });
    adapter.blocks.set(3n, {
      header: { number: 3n, hash: mkHash('op3'), parentHash: mkHash('op2'), time: new Date('2026-12-20T00:00:03Z') },
      transfers: [],
      sweepFacts: [],
    });
    adapter.blocks.set(4n, null); // true poison pill
    adapter.blocks.set(5n, {
      header: { number: 5n, hash: mkHash('op5'), parentHash: mkHash('op4'), time: new Date('2026-12-20T00:00:05Z') },
      transfers: [],
      sweepFacts: [],
    });
    adapter.tipHeight = 5n;

    await worker.stepOnce(); // ingests 2 & 3 cleanly, fails on 4 (attempt 1)
    expect(worker.metrics.blocksIngested).toBe(3);
    expect(worker.metrics.blocksFailed).toBe(0);

    await worker.stepOnce(); // fails on 4 (attempt 2)
    expect(worker.metrics.blocksFailed).toBe(0);

    await worker.stepOnce(); // fails on 4 (attempt 3 -> probes 5 -> 5 succeeds! Marks 4 failed and ingests 5!)
    expect(worker.metrics.blocksFailed).toBe(1);
    expect(worker.metrics.blocksIngested).toBe(4); // blocks 1, 2, 3, 5

    const failedBlock = await getMonitorRingBlock(redis, 'eip155:10', 4n);
    expect(failedBlock?.status).toBe('failed');
    expect(failedBlock?.errorMessage).toBe('null_block_response');

    await worker.stop();
  });

  it('EvmMonitorAdapter batches [getBlock, getBlockReceipts] in 1 HTTP call, extracts native+ERC20+unknown+Swept with 0 eth_getLogs & 0 finality RPCs, and auto-falls back on -32601', async () => {
    const ERC20_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const SWEPT_ABI = parseAbiItem(
      'event Swept(address indexed asset, address indexed destination, uint256 amount, uint256 fee, bool feeToTreasury)',
    );
    const SWEPT_TOPIC = toEventSelector(SWEPT_ABI).toLowerCase();
    const paddedDeposit = `0x000000000000000000000000${DEPOSIT_ADDR.slice(2).toLowerCase()}`;
    const paddedSender = `0x000000000000000000000000${'12'.repeat(20)}`;
    const paddedDest = `0x000000000000000000000000${DEST_ADDR.slice(2).toLowerCase()}`;
    const paddedUsdc = `0x000000000000000000000000${BASE_USDC.slice(2).toLowerCase()}`;

    const blkHash100 = `0x${'10'.repeat(32)}`;
    const blkHash101 = `0x${'11'.repeat(32)}`;
    const txNative = `0x${'21'.repeat(32)}`;
    const txUsdc = `0x${'22'.repeat(32)}`;
    const txSweep = `0x${'23'.repeat(32)}`;

    const sweptData = encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint256' }, { type: 'bool' }],
      [99_500_000n, 500_000n, true],
    );

    let httpPosts = 0;
    const calledMethods: string[] = [];

    const pool = new RpcProviderPool({
      network: 'eip155:8453',
      jitterMs: 0,
      providers: [
        {
          name: 'mock-base',
          url: 'https://mock-base.example.com',
          capabilities: {
            trace: false,
            archive: false,
            blockReceipts: true,
            maxBatchSize: 16,
            maxLogRange: 1000,
            maxOrList: 100,
          },
        },
      ],
      fetchFn: (_input, init) => {
        httpPosts += 1;
        const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '[]') as
          | Array<{ id: number; method: string; params: unknown[] }>
          | { id: number; method: string; params: unknown[] };
        const reqs = Array.isArray(parsed) ? parsed : [parsed];
        const handleOne = (req: { id: number; method: string; params: unknown[] }) => {
          calledMethods.push(req.method);
          if (req.method === 'eth_getBlockByNumber') {
            const tag = String(req.params[0]);
            if (tag === '0x64') {
              return {
                jsonrpc: '2.0',
                id: req.id,
                result: {
                  number: '0x64',
                  hash: blkHash100,
                  parentHash: `0x${'09'.repeat(32)}`,
                  timestamp: '0x69460000',
                  transactions: [
                    { hash: txNative, from: `0x${'12'.repeat(20)}`, to: DEPOSIT_ADDR, value: '0xde0b6b3a7640000' },
                    { hash: txUsdc, from: `0x${'12'.repeat(20)}`, to: BASE_USDC, value: '0x0' },
                  ],
                },
              };
            }
            return {
              jsonrpc: '2.0',
              id: req.id,
              result: {
                number: '0x65',
                hash: blkHash101,
                parentHash: blkHash100,
                timestamp: '0x69460002',
                transactions: [{ hash: txSweep, from: `0x${'44'.repeat(20)}`, to: DEPOSIT_ADDR, value: '0x0' }],
              },
            };
          }
          if (req.method === 'eth_getBlockReceipts') {
            const tag = String(req.params[0]);
            if (tag === '0x64') {
              return {
                jsonrpc: '2.0',
                id: req.id,
                result: [
                  { transactionHash: txNative, blockHash: blkHash100, status: '0x1', from: `0x${'12'.repeat(20)}`, logs: [] },
                  {
                    transactionHash: txUsdc,
                    blockHash: blkHash100,
                    status: '0x1',
                    from: `0x${'12'.repeat(20)}`,
                    logs: [
                      {
                        address: BASE_USDC,
                        topics: [ERC20_TOPIC, paddedSender, paddedDeposit],
                        data: '0x0000000000000000000000000000000000000000000000000000000005f5e100',
                        transactionHash: txUsdc,
                        logIndex: '0x0',
                        blockHash: blkHash100,
                      },
                    ],
                  },
                ],
              };
            }
            return {
              jsonrpc: '2.0',
              id: req.id,
              result: [
                {
                  transactionHash: txSweep,
                  blockHash: blkHash101,
                  status: '0x1',
                  from: `0x${'44'.repeat(20)}`,
                  logs: [
                    {
                      address: DEPOSIT_ADDR,
                      topics: [SWEPT_TOPIC, paddedUsdc, paddedDest],
                      data: sweptData,
                      transactionHash: txSweep,
                      logIndex: '0x0',
                      blockHash: blkHash101,
                    },
                  ],
                },
              ],
            };
          }
          return { jsonrpc: '2.0', id: req.id, result: [] };
        };

        const firstReq = reqs[0];
        const out = Array.isArray(parsed)
          ? reqs.map(handleOne)
          : firstReq !== undefined
            ? handleOne(firstReq)
            : {};
        return Promise.resolve(new Response(JSON.stringify(out), { status: 200 }));
      },
    });

    const evm = new EvmMonitorAdapter({
      network: 'eip155:8453',
      pool,
      registry: registry.client,
      batchBlocks: 4,
    });

    const frames = await evm.fetchWindow(100n, 101n, watch);
    expect(httpPosts).toBe(1); // 2 blocks + 2 receipt sets in ONE single HTTP batch POST!
    expect(calledMethods).not.toContain('eth_getLogs');
    expect(calledMethods).not.toContain('eth_getTransactionReceipt');
    expect(frames).toHaveLength(2);
    expect(frames[0]?.candidates).toHaveLength(2); // 1 native ETH + 1 USDC Transfer
    expect(frames[1]?.sweepFacts).toHaveLength(1);
    expect(frames[1]?.sweepFacts[0]?.merchantAmount).toBe(99_500_000n);

    // Automatic -32601 fallback when provider does not whitelist `eth_getBlockReceipts` (e.g. AVAX/OP public)
    const fallbackPool = new RpcProviderPool({
      network: 'eip155:8453',
      jitterMs: 0,
      providers: [
        {
          name: 'no-receipts',
          url: 'https://no-receipts.example.com',
          capabilities: {
            trace: false,
            archive: false,
            blockReceipts: true,
            maxBatchSize: 16,
            maxLogRange: 1000,
            maxOrList: 100,
          },
        },
      ],
      fetchFn: (_input, init) => {
        const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '[]') as
          | Array<{ id: number; method: string; params: unknown[] }>
          | { id: number; method: string; params: unknown[] };
        const reqs = Array.isArray(parsed) ? parsed : [parsed];
        const handleOne = (req: { id: number; method: string; params: unknown[] }) => {
          if (req.method === 'eth_getBlockReceipts') {
            return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'method not found' } };
          }
          if (req.method === 'eth_getBlockByNumber') {
            return {
              jsonrpc: '2.0',
              id: req.id,
              result: {
                number: '0x64',
                hash: blkHash100,
                parentHash: `0x${'09'.repeat(32)}`,
                timestamp: '0x69460000',
                transactions: [],
              },
            };
          }
          if (req.method === 'eth_getLogs') {
            const filter = req.params[0] as { address?: string[] };
            if (filter.address !== undefined) {
              return {
                jsonrpc: '2.0',
                id: req.id,
                result: [
                  {
                    address: BASE_USDC,
                    topics: [ERC20_TOPIC, paddedSender, paddedDeposit],
                    data: '0x0000000000000000000000000000000000000000000000000000000005f5e100',
                    transactionHash: txUsdc,
                    logIndex: '0x0',
                    blockHash: blkHash100,
                  },
                ],
              };
            }
            return { jsonrpc: '2.0', id: req.id, result: [] };
          }
          if (req.method === 'eth_getTransactionReceipt') {
            return {
              jsonrpc: '2.0',
              id: req.id,
              result: { transactionHash: txUsdc, status: '0x1', logs: [{ logIndex: '0x0' }] },
            };
          }
          return { jsonrpc: '2.0', id: req.id, result: null };
        };
        const firstReq = reqs[0];
        const out = Array.isArray(parsed)
          ? reqs.map(handleOne)
          : firstReq !== undefined
            ? handleOne(firstReq)
            : {};
        return Promise.resolve(new Response(JSON.stringify(out), { status: 200 }));
      },
    });

    const fallbackEvm = new EvmMonitorAdapter({
      network: 'eip155:8453',
      pool: fallbackPool,
      registry: registry.client,
    });
    const fbFrames = await fallbackEvm.fetchWindow(100n, 100n, watch);
    expect(fallbackPool.isCapabilitySupported('no-receipts', 'blockReceipts')).toBe(false);
    expect(fbFrames[0]?.candidates).toHaveLength(1);
    expect(fbFrames[0]?.candidates[0]?.amount).toBe(100_000_000n);
  });

  it('SuiMonitorAdapter uses 1 gRPC call per checkpoint (0 extra finalHead calls) and canonicalizes Move coin types accurately', async () => {
    // 1. Sui gRPC single-call checkpoint & 0-call finalHead verification
    const suiDeposit = `0x${'77'.repeat(32)}`;
    const suiWatch = {
      mayContain: (a: string) => a.toLowerCase() === suiDeposit.toLowerCase(),
      lookup: () => undefined,
      resolve: (a: string) =>
        Promise.resolve(
          a.toLowerCase() === suiDeposit.toLowerCase()
            ? {
                digest: Buffer.alloc(32, 7),
                family: 'sui',
                network: 'sui:mainnet',
                deposit: suiDeposit,
                depositBytes: Buffer.alloc(32, 0x77),
                asset: 'sui:mainnet/slip44:784',
                createdAt: new Date(),
              }
            : undefined,
        ),
      isEmpty: () => false,
      all: () => [],
    };

    let suiCalls = 0;
    const fakeSuiClient: SuiCheckpointClient = {
      getLatestCheckpointHeight(): Promise<bigint> {
        suiCalls += 1;
        return Promise.resolve(500n);
      },
      getCheckpoint(seq: bigint): Promise<SuiNormalizedCheckpoint | null> {
        suiCalls += 1;
        return Promise.resolve({
          sequenceNumber: seq,
          digest: `cp-${seq.toString(10)}`,
          previousDigest: `cp-${(seq - 1n).toString(10)}`,
          time: new Date('2026-12-20T00:00:00Z'),
          transactions: [
            {
              digest: `tx-${seq.toString(10)}`,
              sender: `0x${'11'.repeat(32)}`,
              succeeded: true,
              balanceChanges: [
                { address: suiDeposit, coinType: '0x2::sui::SUI', amount: '2500000000' },
              ],
              events: [],
            },
          ],
        });
      },
    };

    const dummyPool = new RpcProviderPool({
      network: 'sui:mainnet',
      providers: [
        {
          name: 'sui',
          url: 'https://fullnode.mainnet.sui.io:443',
          capabilities: {
            trace: false,
            archive: false,
            blockReceipts: true,
            maxBatchSize: 16,
            maxLogRange: 1000,
            maxOrList: 100,
          },
        },
      ],
    });
    const suiAdapter = new SuiMonitorAdapter({
      network: 'sui:mainnet',
      pool: dummyPool,
      registry: registry.client,
      grpcClient: fakeSuiClient,
    });

    const tip = await suiAdapter.tip();
    expect(suiCalls).toBe(1);
    const fin = await suiAdapter.finalHead(tip);
    expect(fin.number).toBe(500n);
    expect(suiCalls).toBe(1); // 0 extra RPC calls for finalHead!

    const cpFrames = await suiAdapter.fetchWindow(500n, 500n, suiWatch);
    expect(suiCalls).toBe(2); // ONLY 1 call for the whole checkpoint (vs 6-9 in old JSON-RPC)!
    expect(cpFrames[0]?.candidates).toHaveLength(1);
    expect(cpFrames[0]?.candidates[0]?.amount).toBe(2_500_000_000n);

    // 2. Sui exact native coin canonicalization (prevents spoofed `0xevil::sui::SUI`!)
    expect(encodeSuiCoinCaip19('sui:mainnet', '0x2::sui::SUI')).toBe('sui:mainnet/slip44:784');
    expect(
      encodeSuiCoinCaip19(
        'sui:mainnet',
        '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI',
      ),
    ).toBe('sui:mainnet/slip44:784');
    expect(
      encodeSuiCoinCaip19(
        'sui:testnet',
        '0000000000000000000000000000000000000000000000000000000000000002::sui::SUI',
      ),
    ).toBe('sui:testnet/slip44:784');
    expect(
      encodeSuiCoinCaip19(
        'sui:testnet',
        'a1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::fee::FEE',
      ),
    ).toBe(
      `sui:testnet/coin:${encodeURIComponent(
        '0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::fee::FEE',
      )}`,
    );
    expect(encodeSuiCoinCaip19('sui:mainnet', '0xdead::sui::SUI')).toBe(
      'sui:mainnet/coin:0x000000000000000000000000000000000000000000000000000000000000dead%3A%3Asui%3A%3ASUI',
    );
    expect(
      encodeSuiCoinCaip19(
        'sui:mainnet',
        '0xabc::pool::LP<0x2::sui::SUI, 0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC>',
      ),
    ).toBe(
      `sui:mainnet/coin:${encodeURIComponent(
        '0x0000000000000000000000000000000000000000000000000000000000000abc::pool::LP<0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI,0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC>',
      )}`,
    );
  });

  it('Solana O(1) block_follower scans getBlocks/getBlock(accounts) with owner-based unknown SPL detection, cryptographic skipped-slot fast path, and WatchSet negative LRU caching', async () => {
    const solDeposit = 'So1DepositPda111111111111111111111111111111';
    const customAta = 'CustomUnknownTokenAta1111111111111111111111';
    const customMint = 'CustomMint111111111111111111111111111111111';
    const solNet = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
    const solRegNet = registry.client.getNetwork(solNet);
    const solNetRefHex = (solRegNet?.networkRef ?? '0x01').replace(/^0x/i, '');
    const solIdText = encodeId({
      family: FAMILY_CODES.solana,
      scheme: 1,
      networkRef: Uint8Array.from(Buffer.from(solNetRefHex, 'hex')),
      anchor: new Uint8Array(32).fill(0x11),
      destination: new Uint8Array(32).fill(0x22),
      nonce: new Uint8Array(16).fill(0x99),
      terms: [],
    });
    const solDecoded = decodeId(solIdText);
    const solDigest = Buffer.from(computeDigest(solDecoded.payload));

    const solWatch = {
      mayContain: (a: string) => a === solDeposit,
      lookup: (a: string) =>
        a === solDeposit
          ? {
              digest: solDigest,
              family: 'solana',
              network: solNet,
              deposit: solDeposit,
              depositBytes: Buffer.alloc(32, 0x99),
              asset: `${solNet}/slip44:501`,
              createdAt: new Date(),
            }
          : undefined,
      resolve: (a: string) =>
        Promise.resolve(
          a === solDeposit
            ? {
                digest: solDigest,
                family: 'solana',
                network: solNet,
                deposit: solDeposit,
                depositBytes: Buffer.alloc(32, 0x99),
                asset: `${solNet}/slip44:501`,
                createdAt: new Date(),
              }
            : undefined,
        ),
      isEmpty: () => false,
      all: () => [],
    };

    const calledMethods: string[] = [];
    const blockPool = new RpcProviderPool({
      network: solNet,
      jitterMs: 0,
      providers: [
        {
          name: 'sol-blocks',
          url: 'https://sol-blocks.example.com',
          capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
      ],
      fetchFn: (_input, init) => {
        const req = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
          method: string;
          params: unknown[];
        };
        calledMethods.push(req.method);
        if (req.method === 'getSlot') {
          return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 102 }), { status: 200 }));
        }
        if (req.method === 'getBlocks') {
          // Slot 101 was legitimately skipped by consensus!
          return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: [100, 102] }), { status: 200 }));
        }
        if (req.method === 'getBlock') {
          const slot = Number(req.params[0]);
          if (slot === 100) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: 1,
                  result: {
                    blockhash: 'HashSlot100',
                    previousBlockhash: 'HashSlot99',
                    blockTime: 1_766_200_000,
                    transactions: [
                      {
                        transaction: {
                          signatures: ['sigNativeAndCustomSpl'],
                          accountKeys: [
                            { pubkey: 'Payer11111111111111111111111111111111111111' },
                            { pubkey: solDeposit },
                            { pubkey: customAta },
                          ],
                        },
                        meta: {
                          err: null,
                          preBalances: [5_000_000, 0, 0],
                          postBalances: [3_000_000, 1_995_000, 0],
                          preTokenBalances: [],
                          postTokenBalances: [
                            {
                              accountIndex: 2,
                              mint: customMint,
                              owner: solDeposit, // Unknown custom SPL token matched purely via PDA owner!
                              uiTokenAmount: { amount: '75000000' },
                            },
                          ],
                        },
                      },
                    ],
                  },
                }),
                { status: 200 },
              ),
            );
          }
          if (slot === 102) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: 1,
                  result: {
                    blockhash: 'HashSlot102',
                    previousBlockhash: 'HashSlot100', // Directly chains across skipped slot 101!
                    blockTime: 1_766_200_001,
                    transactions: [],
                  },
                }),
                { status: 200 },
              ),
            );
          }
        }
        return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }), { status: 200 }));
      },
    });

    const solAdapter = new SolanaMonitorAdapter({
      network: solNet,
      pool: blockPool,
      registry: registry.client,
    });

    expect(solAdapter.mode).toBe('block_follower');
    expect(solAdapter.sparseBlockHeights).toBe(true);

    // 1. O(1) fetchWindow skips slot 101 and extracts BOTH native SOL + unknown custom SPL token via `owner` with 0 getTransaction calls!
    const frames = await solAdapter.fetchWindow(100n, 102n, solWatch);
    expect(frames).toHaveLength(2);
    expect(frames[0]?.header.number).toBe(100n);
    expect(frames[0]?.candidates).toHaveLength(2);
    expect(frames[0]?.candidates[0]?.asset).toBe(`${solNet}/slip44:501`);
    expect(frames[0]?.candidates[0]?.amount).toBe(1_995_000n);
    expect(frames[0]?.candidates[1]?.asset).toBe(`${solNet}/token:${customMint}`);
    expect(frames[0]?.candidates[1]?.amount).toBe(75_000_000n);
    expect(frames[1]?.header.number).toBe(102n);
    expect(frames[1]?.header.parentHash).toBe('HashSlot100');
    expect(calledMethods).not.toContain('getTransaction');

    // 2. Cryptographic skipped-slot fast path in BlockFollowerWorker.ingestStreamedFrame:
    //    slot 100 -> slot 102 (parentHash = HashSlot100) ingests directly with ZERO gap-backfill HTTP calls!
    await dataSource.getRepository(PaymentEntity).save({
      digest: solDigest,
      idBytes: Buffer.from(solDecoded.payload),
      format: 2,
      family: 'solana',
      scheme: 1,
      networkRef: Buffer.from(solDecoded.fields.networkRef),
      network: solNet,
      anchor: Buffer.from(solDecoded.fields.anchor),
      destination: Buffer.from(solDecoded.fields.destination),
      destinationCaip10: `${solNet}:${solDeposit}`,
      nonce: Buffer.from(solDecoded.fields.nonce),
      terms: Buffer.alloc(0),
      asset: `${solNet}/slip44:501`,
      amount: null,
      quoteExpiry: null,
      depositBytes: Buffer.alloc(32, 0x99),
      depositAddress: solDeposit,
      watchAddress: solDeposit,
      ref: paymentRef(solDigest).replace(/-/g, ''),
      kind: 'single',
      livemode: true,
      merchantId: null,
      registeredVia: 'anonymous',
    });

    const solWorker = new BlockFollowerWorker({
      adapter: solAdapter,
      dataSource,
      redis,
      watch: solWatch,
      registry: registry.client,
      holderId: 'sol-sparse-test',
      startBlockNumber: 100n,
      finalHeadPollIntervalMs: 15_000,
      useLiveStream: false,
    });
    const blockCallsBeforeStream = calledMethods.filter((m) => m === 'getBlocks' || m === 'getBlock').length;
    const f0 = frames[0];
    const f1 = frames[1];
    expect(f0).not.toBeNull();
    expect(f1).not.toBeNull();
    if (f0 !== null && f0 !== undefined) await solWorker.ingestStreamedFrame(f0);
    if (f1 !== null && f1 !== undefined) await solWorker.ingestStreamedFrame(f1);
    expect(calledMethods.filter((m) => m === 'getBlocks' || m === 'getBlock').length).toBe(
      blockCallsBeforeStream,
    ); // ZERO HTTP gap-backfill calls for skipped slot 101!
    expect(solWorker.metrics.blocksIngested).toBe(2);
    const solTransferRows: Array<{ asset: string; amount: string; status: string }> =
      await dataSource.query(
        `SELECT asset, amount::text AS amount, status FROM transfers WHERE network = $1 ORDER BY asset ASC`,
        [solNet],
      );
    expect(solTransferRows).toHaveLength(2);
    expect(solTransferRows.every((r) => r.status === 'confirmed')).toBe(true);
    await solWorker.stop();

    // 3. WatchSetManager negative LRU cache prevents repeat DB queries on Bloom false positives!
    const negWatch = new WatchSetManager({ dataSource, family: 'solana', networkFilter: solNet });
    await negWatch.reload();
    // Force a synthetic Bloom collision for an address that does NOT exist in Postgres
    const fpAddr = 'HotRaydiumPool11111111111111111111111111111';
    (negWatch as unknown as { bloom: { add(k: string): void } }).bloom.add(fpAddr);
    let dbQueries = 0;
    const origQuery = dataSource.query.bind(dataSource);
    const spyQuery = (sql: string, params?: unknown[]) => {
      dbQueries += 1;
      return origQuery(sql, params);
    };
    (dataSource as unknown as { query: typeof spyQuery }).query = spyQuery;
    try {
      expect(await negWatch.resolve(fpAddr)).toBeUndefined();
      expect(dbQueries).toBe(1);
      // Next 50 calls for the same hot Bloom-colliding address MUST hit negative LRU (0 extra DB queries!)
      for (let i = 0; i < 50; i += 1) {
        expect(await negWatch.resolve(fpAddr)).toBeUndefined();
      }
      expect(dbQueries).toBe(1);
    } finally {
      (dataSource as unknown as { query: typeof origQuery }).query = origQuery;
    }
  });

  it('MON-09 / SWP-05: maps failed Sui sweep_coins / sweep_balance txs to deferred SweepFacts and skips funds_accumulator abort code 5', async () => {
    const suiPkg = `0x${'aa'.repeat(32)}`;
    const suiReg = `0x${'bb'.repeat(32)}`;
    const suiDeposit = `0x${'55'.repeat(32)}`;
    const suiDigest = Buffer.alloc(32, 0x3a);
    const suiDigestHex = suiDigest.toString('hex');
    const usdcType = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';

    const baseSnap = getSnapshot();
    const customSnap: Snapshot = {
      ...baseSnap,
      schemeDeployments: [
        ...baseSnap.schemeDeployments.filter(
          (d) => !(d.caip2 === 'sui:mainnet' && d.scheme === 'sui/1'),
        ),
        {
          caip2: 'sui:mainnet',
          scheme: 'sui/1',
          status: 'active',
          anchor: suiReg,
          packageId: suiPkg,
          deployTx: '11111111111111111111111111111111',
          deployBlock: 1,
          treasury: `0x${'99'.repeat(32)}`,
        },
      ],
    };
    const customReg = createRegistryClient(customSnap);

    const bcsPureDigest = new Uint8Array(33);
    bcsPureDigest[0] = 32;
    bcsPureDigest.set(suiDigest, 1);

    const protoCheckpoint = GrpcTypes.Checkpoint.create({
      sequenceNumber: 888n,
      digest: 'cp-888',
      summary: { previousDigest: 'cp-887' },
      transactions: [
        {
          digest: 'tx-failed-deny-list',
          transaction: {
            sender: `0x${'12'.repeat(32)}`,
            kind: {
              data: {
                oneofKind: 'programmableTransaction',
                programmableTransaction: {
                  inputs: [
                    { pure: bcsPureDigest },
                  ],
                  commands: [
                    {
                      command: {
                        oneofKind: 'moveCall',
                        moveCall: {
                          package: suiPkg,
                          module: 'deposit',
                          function: 'sweep_coins',
                          typeArguments: [usdcType],
                          arguments: [{ input: 0 }],
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
          effects: {
            status: {
              success: false,
              error: {
                description: 'coin deny list rejected recipient',
                errorDetails: {
                  oneofKind: 'abort',
                  abort: {
                    abortCode: 1n,
                    location: { module: 'deny_list' },
                  },
                },
              },
            },
          },
          balanceChanges: [],
        },
        {
          digest: 'tx-failed-funds-moved',
          transaction: {
            sender: `0x${'12'.repeat(32)}`,
            kind: {
              data: {
                oneofKind: 'programmableTransaction',
                programmableTransaction: {
                  inputs: [{ pure: bcsPureDigest }],
                  commands: [
                    {
                      command: {
                        oneofKind: 'moveCall',
                        moveCall: {
                          package: suiPkg,
                          module: 'deposit',
                          function: 'sweep_balance',
                          typeArguments: ['0x2::sui::SUI'],
                          arguments: [{ input: 0 }],
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
          effects: {
            status: {
              success: false,
              error: {
                description: 'EObjectFundsInsufficient',
                errorDetails: {
                  oneofKind: 'abort',
                  abort: {
                    abortCode: 5n,
                    location: { module: 'funds_accumulator' },
                  },
                },
              },
            },
          },
          balanceChanges: [],
        },
      ],
    });

    const normalized = normalizeSuiCheckpointProto(protoCheckpoint);
    expect(normalized).not.toBeNull();
    expect(normalized?.transactions).toHaveLength(2);
    expect(normalized?.transactions[0]?.failedMoveCalls?.[0]?.digestHex).toBe(suiDigestHex);

    const suiWatch = {
      mayContain: () => true,
      lookup: () => undefined,
      resolve: () => Promise.resolve(undefined),
      resolveByDigest: (hex: string) =>
        Promise.resolve(
          hex.toLowerCase() === suiDigestHex
            ? {
                digest: suiDigest,
                family: 'sui',
                network: 'sui:mainnet',
                deposit: suiDeposit,
                depositBytes: Buffer.alloc(32, 0x55),
                asset: encodeSuiCoinCaip19('sui:mainnet', usdcType),
                createdAt: new Date(),
              }
            : undefined,
        ),
      isEmpty: () => false,
      all: () => [],
    };

    const dummyPool = new RpcProviderPool({
      network: 'sui:mainnet',
      providers: [
        {
          name: 'sui',
          url: 'https://fullnode.mainnet.sui.io:443',
          capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
      ],
    });
    const suiAdapter = new SuiMonitorAdapter({
      network: 'sui:mainnet',
      pool: dummyPool,
      registry: customReg,
    });

    const scanned = await suiAdapter.parseCheckpoint(normalized as SuiNormalizedCheckpoint, suiWatch);
    expect(scanned.candidates).toHaveLength(0);
    expect(scanned.sweepFacts).toHaveLength(1);
    expect(scanned.sweepFacts[0]?.txHash).toBe('tx-failed-deny-list');
    expect(scanned.sweepFacts[0]?.kind).toBe('deferred');
    expect(scanned.sweepFacts[0]?.source).toBe(`failed:${suiDeposit}:${usdcType}`);
    expect(scanned.sweepFacts[0]?.failureReason).toContain('MoveAbort(deny_list, 1)');
  });

  it('MON-07: parses Solana processStreamTransaction (swept + pay-and-sweep-in-one-tx, deferred, reverted) and subscribeCheckpoints WS failover on -32601', async () => {
    const solNet = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
    const depositBytes = new Uint8Array(32).fill(0x21);
    const depositAddr = formatSolanaAddress(depositBytes);
    const destBytes = new Uint8Array(32).fill(0x22);
    const mintBytes = new Uint8Array(32).fill(0x33);
    const mintAddr = formatSolanaAddress(mintBytes);
    const digestBytes = Buffer.alloc(32, 0x44);
    const digestHex = digestBytes.toString('hex');
    const payerAddr = formatSolanaAddress(new Uint8Array(32).fill(0x55));

    const watchStub = {
      mayContain: (a: string) => a === depositAddr,
      lookup: () => undefined,
      resolve: (a: string) =>
        Promise.resolve(
          a === depositAddr
            ? {
                digest: digestBytes,
                family: 'solana',
                network: solNet,
                deposit: depositAddr,
                depositBytes: Buffer.from(depositBytes),
                asset: `${solNet}/slip44:501`,
                createdAt: new Date(),
              }
            : undefined,
        ),
      isEmpty: () => false,
      all: () => [
        {
          digest: digestBytes,
          family: 'solana',
          network: solNet,
          deposit: depositAddr,
          depositBytes: Buffer.from(depositBytes),
          asset: `${solNet}/slip44:501`,
          createdAt: new Date(),
        },
      ],
    };

    const ws1 = await startMockWsServer((msg, send) => {
      const req = JSON.parse(msg) as { id: number };
      send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32601, message: 'Method not found: blockSubscribe' },
        }),
      );
    });

    const ws2 = await startMockWsServer((msg, send) => {
      const req = JSON.parse(msg) as { id: number };
      send(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: 42 }));
      send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'blockNotification',
          params: {
            result: {
              value: {
                slot: 777,
                block: {
                  blockhash: 'WsHash777',
                  previousBlockhash: 'WsHash776',
                  blockTime: 1_766_200_777,
                  transactions: [
                    {
                      transaction: {
                        signatures: ['sigWsNative'],
                        accountKeys: [{ pubkey: payerAddr }, { pubkey: depositAddr }],
                      },
                      meta: {
                        err: null,
                        preBalances: [10_000_000, 0],
                        postBalances: [8_000_000, 2_000_000],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      );
    });

    try {
      const pool = new RpcProviderPool({
        network: solNet,
        jitterMs: 0,
        providers: [
          {
            name: 'sol-ws-1',
            url: 'https://sol-1.example.com',
            wsUrl: ws1.url,
            capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
          },
          {
            name: 'sol-ws-2',
            url: 'https://sol-2.example.com',
            wsUrl: ws2.url,
            capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
          },
        ],
      });
      const adapter = new SolanaMonitorAdapter({
        network: solNet,
        pool,
        registry: registry.client,
      });

      // 1. Native pay-and-sweep-in-one-tx: payer funds 2,000,000 and sweep drains it in same tx (rawDelta = 0, sweptTotal = 2,000,000)
      const nativePayAndSweep = await adapter.processStreamTransaction(
        {
          slot: 500,
          blockTime: 1_766_200_500,
          transaction: {
            signatures: ['sigPayAndSweepNative'],
            accountKeys: [{ pubkey: payerAddr }, { pubkey: depositAddr }],
          },
          meta: {
            err: null,
            preBalances: [5_000_000, 0],
            postBalances: [3_000_000, 0],
            logMessages: [
              formatSolanaSweptLog({
                mintBytes: new Uint8Array(32),
                digestBytes,
                destBytes,
                merchantAmount: 1_990_000n,
                fee: 10_000n,
                feeTo: 0,
              }),
            ],
          },
        },
        'sigPayAndSweepNative',
        'finalized',
        watchStub,
      );
      expect(nativePayAndSweep.transfers).toHaveLength(1);
      expect(nativePayAndSweep.transfers[0]?.amount).toBe(2_000_000n);
      expect(nativePayAndSweep.transfers[0]?.asset).toBe(`${solNet}/slip44:501`);
      expect(nativePayAndSweep.sweepFacts).toHaveLength(1);
      expect(nativePayAndSweep.sweepFacts[0]?.kind).toBe('swept');
      expect(nativePayAndSweep.sweepFacts[0]?.merchantAmount).toBe(1_990_000n);
      expect(nativePayAndSweep.sweepFacts[0]?.feeAmount).toBe(10_000n);

      // 2. SPL zkpay.deferred log -> emits deferred SweepFact
      const splDeferred = await adapter.processStreamTransaction(
        {
          slot: 501,
          blockTime: 1_766_200_501,
          transaction: {
            signatures: ['sigDeferredSpl'],
            accountKeys: [{ pubkey: payerAddr }, { pubkey: depositAddr }],
          },
          meta: {
            err: null,
            preBalances: [5_000_000, 0],
            postBalances: [4_995_000, 0],
            logMessages: [
              formatSolanaDeferredLog({
                mintBytes: parseSolanaAddress(mintAddr),
                digestBytes,
                destBytes,
                amountHeld: 50_000_000n,
                reasonCode: 3,
              }),
            ],
          },
        },
        'sigDeferredSpl',
        'finalized',
        watchStub,
      );
      expect(splDeferred.transfers).toHaveLength(0);
      expect(splDeferred.sweepFacts).toHaveLength(1);
      expect(splDeferred.sweepFacts[0]?.kind).toBe('deferred');
      expect(splDeferred.sweepFacts[0]?.source).toBe(`deferred:${depositAddr}`);
      expect(splDeferred.sweepFacts[0]?.asset).toBe(`${solNet}/token:${mintAddr}`);
      expect(splDeferred.sweepFacts[0]?.merchantAmount).toBe(50_000_000n);

      // 3. Reverted tx -> completely ignored
      const reverted = await adapter.processStreamTransaction(
        {
          slot: 502,
          blockTime: 1_766_200_502,
          transaction: {
            signatures: ['sigReverted'],
            accountKeys: [{ pubkey: payerAddr }, { pubkey: depositAddr }],
          },
          meta: {
            err: { InstructionError: [0, 'Custom'] },
            preBalances: [5_000_000, 0],
            postBalances: [3_000_000, 2_000_000],
          },
        },
        'sigReverted',
        'finalized',
        watchStub,
      );
      expect(reverted.transfers).toHaveLength(0);
      expect(reverted.sweepFacts).toHaveLength(0);

      // 4. Live WS subscribeCheckpoints: caches -32601 on sol-ws-1 and fails over to sol-ws-2
      const ac = new AbortController();
      const receivedSlots: bigint[] = [];
      await adapter.subscribeCheckpoints(
        ac.signal,
        (frame) => {
          receivedSlots.push(frame.header.number);
          expect(frame.candidates).toHaveLength(1);
          expect(frame.candidates[0]?.amount).toBe(2_000_000n);
          ac.abort();
          return Promise.resolve();
        },
        watchStub,
      );
      expect(pool.isCapabilitySupported('sol-ws-1', 'blockSubscribe')).toBe(false);
      expect(receivedSlots).toEqual([777n]);
      expect(digestHex).toHaveLength(64);
    } finally {
      await Promise.all([ws1.close(), ws2.close()]);
    }
  });
});
