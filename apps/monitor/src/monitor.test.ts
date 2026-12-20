import { RegistryProvider } from '@app/chain';
import {
  PaymentEntity,
  SettlementEntity,
  TransferEntity,
  createAppDataSource,
} from '@app/db';
import {
  CORE_TERM_TAGS,
  FAMILY_CODES,
  decodeId,
  digest as computeDigest,
  encodeId,
  paymentRef,
} from '@zkpay/core';
import { schemeConstants as evmSchemeConstants } from '@zkpay/family-evm';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { WatchSetManager } from './store.js';
import { BlockFollowerWorker } from './worker.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const DEST_ADDR = '0x1111111111111111111111111111111111111111';
const DEPOSIT_ADDR = '0x3333333333333333333333333333333333333333';
const PREFUND_SENDER = 'eip155:8453:0x9999999999999999999999999999999999999999';

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.replace(/^0x/i, ''), 'hex'));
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
  let registry: RegistryProvider;
  let paymentDigest: Buffer;
  let watch: WatchSetManager;

  beforeAll(async () => {
    dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations();
    await dataSource.query(`
      TRUNCATE TABLE
        delivery_attempts, deliveries, events, webhook_endpoints,
        order_payments, orders, settlements, transfers,
        prefund_requests, watched_deposits, sweep_jobs, sweep_transactions, payments,
        monitor_blocks, monitor_address_cursors, monitor_cursors, monitor_leases
      RESTART IDENTITY CASCADE
    `);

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

    await dataSource.query(
      `
      INSERT INTO watched_deposits (digest, family, network, address, kind, asset, tier)
      VALUES ($1, 'eip155', 'eip155:8453', $2, 'deposit', NULL, 'hot')
      `,
      [paymentDigest, DEPOSIT_ADDR.toLowerCase()],
    );

    watch = new WatchSetManager({ dataSource, family: 'eip155' });
    await watch.reload();
  });

  afterAll(async () => {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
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
      watch,
      registry: registry.client,
      holderId: 'mon-1',
      reorgWindow: 3,
      startBlockNumber: 1n,
      prefundSenders: new Set([PREFUND_SENDER.toLowerCase()]),
    });

    // Second worker started on SAME network must NOT steal the live lease (`MON-01`)
    const worker2 = new BlockFollowerWorker({
      adapter,
      dataSource,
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

    // Finalized SweepFact wrote `settlements` row and moved payment to `paid` + `forwarded`!
    const settlements = await dataSource.getRepository(SettlementEntity).find();
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.merchantAmount).toBe('99500000');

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
});
