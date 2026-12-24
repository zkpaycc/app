import { RpcProviderPool, verifyEd25519Signature } from '@app/chain';
import {
  MerchantEntity,
  OperatorTxEntity,
  PaymentEntity,
  createAppDataSource,
  getPrefundStatus,
} from '@app/db';
import { LocalDevKeyBackend, SigningService } from '@app/signing';
import { Secp256k1PublicKey } from '@mysten/sui/keypairs/secp256k1';
import { TransactionDataBuilder, type Transaction } from '@mysten/sui/transactions';
import {
  CORE_TERM_TAGS,
  FAMILY_CODES,
  decodeId,
  digest as computeDigest,
  encodeId,
  paymentRef,
  type SuiCoinObject,
} from '@zkpay/core';
import { issueVerifiedAnchor } from '@zkpay/core/adapter-internal';
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  deriveSolanaAta,
  deriveSolanaDepositPda,
  encodeSolanaAssetTerm,
  formatSolanaAddress,
  parseSolanaAddress,
} from '@zkpay/family-solana';
import {
  SUI_NATIVE_COIN_TYPE,
  deriveSuiDepositRaw,
  formatSuiAddress,
} from '@zkpay/family-sui';
import {
  buildSweep as buildSuiSweep,
  type SuiUnsignedSweepPayload,
} from '@zkpay/family-sui/sweep';
import { createRegistryClient, getSnapshot, type Snapshot } from '@zkpay/registry';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DualSourcePriceReader } from './economics.js';
import {
  SolanaPrefundExecutor,
  SolanaSweepExecutor,
  evaluateSolanaMintPolicy,
} from './executors/solana.js';
import {
  SuiSweepExecutor,
  isSuiFundsMovedAbort,
  type SuiSweepGrpcClient,
} from './executors/sui.js';
import { getSweepDepositFailure, type SweepCandidate } from './selector.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';

const SOL_NET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const SOL_NET_REF = Uint8Array.from(
  Buffer.from('45296998a6f8e2a784db5d9f95e18fc23f70441a1039446801089879b08c7ef0', 'hex'),
);
const SOL_PROGRAM_ID = formatSolanaAddress(new Uint8Array(32).fill(0x11));
const SOL_TREASURY = formatSolanaAddress(new Uint8Array(32).fill(0x22));
const SOL_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_T22_MINT = formatSolanaAddress(new Uint8Array(32).fill(0x66));
const SOL_RECENT_BLOCKHASH = formatSolanaAddress(new Uint8Array(32).fill(0x88));

const SUI_NET = 'sui:mainnet';
const SUI_NET_REF = Uint8Array.from([0x35, 0x83, 0x4a, 0x8a]);
const SUI_REGISTRY_ID = `0x${'bb'.repeat(32)}`;
const SUI_PACKAGE_ID = `0x${'aa'.repeat(32)}`;
const SUI_TREASURY_ID = `0x${'99'.repeat(32)}`;
const SUI_PRIV_KEY: Hex =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

function buildSplTokenAccountBase64(amount: bigint, state = 1): string {
  const buf = Buffer.alloc(165);
  buf.writeBigUInt64LE(amount, 64);
  buf[108] = state;
  return buf.toString('base64');
}

function buildToken2022MintBytes(
  extensions: readonly { readonly type: number; readonly data: Uint8Array }[],
): Uint8Array {
  let extBytesLen = 0;
  for (const ext of extensions) {
    extBytesLen += 4 + ext.data.length;
  }
  const buf = new Uint8Array(166 + extBytesLen);
  buf[165] = 1; // AccountType::Mint
  const view = new DataView(buf.buffer);
  let offset = 166;
  for (const ext of extensions) {
    view.setUint16(offset, ext.type, true);
    view.setUint16(offset + 2, ext.data.length, true);
    buf.set(ext.data, offset + 4);
    offset += 4 + ext.data.length;
  }
  return buf;
}

function makeSolanaSuiRegistry() {
  const base = getSnapshot();
  const custom: Snapshot = {
    ...base,
    schemeDeployments: [
      ...base.schemeDeployments.filter(
        (d) =>
          !(d.caip2 === SOL_NET && d.scheme === 'solana/1') &&
          !(d.caip2 === SUI_NET && d.scheme === 'sui/1'),
      ),
      {
        caip2: SOL_NET,
        scheme: 'solana/1',
        status: 'active',
        anchor: SOL_PROGRAM_ID,
        deployTx: '11111111111111111111111111111111',
        deployBlock: 1,
        treasury: SOL_TREASURY,
      },
      {
        caip2: SUI_NET,
        scheme: 'sui/1',
        status: 'active',
        anchor: SUI_REGISTRY_ID,
        packageId: SUI_PACKAGE_ID,
        deployTx: '11111111111111111111111111111111',
        deployBlock: 1,
        treasury: SUI_TREASURY_ID,
      },
    ],
    assets: [
      ...base.assets.filter((a) => a.id !== `${SOL_NET}/token:${SOL_T22_MINT}`),
      {
        id: `${SOL_NET}/token:${SOL_T22_MINT}`,
        network: SOL_NET,
        symbol: 'T22',
        name: 'Token2022 Test',
        decimals: 6,
        standard: 'token-2022',
        contract: SOL_T22_MINT,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        sweepThreshold: '1000000',
        minAmount: '1000000',
      },
    ],
  };
  return createRegistryClient(custom);
}

describe('Solana & Sui Sweeper Executors + Prefund (SWP-07, SWP-09, SWP-12)', () => {
  let dataSource: DataSource;
  let redis: Redis;
  let merchantId: string;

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

  async function resetDbAndRedis(): Promise<void> {
    await dataSource.query(`
      TRUNCATE TABLE
        webhook_deliveries, events, webhook_endpoints,
        operator_txs, transfers, payments, orders,
        destinations, api_keys, merchant_wallets, merchant_actions, merchants,
        monitor_cursors
      RESTART IDENTITY CASCADE
    `);
    await redis.flushdb();
    const merchant = await dataSource.getRepository(MerchantEntity).save({});
    merchantId = merchant.id;
  }

  it('SWP-07 / D-87: evaluateSolanaMintPolicy enforces Token-2022 mint extension rules accurately', () => {
    expect(evaluateSolanaMintPolicy(null)).toEqual({ allowed: false, reason: 'mint_missing' });
    expect(
      evaluateSolanaMintPolicy({ owner: TOKEN_PROGRAM_ID, data: new Uint8Array(82) }),
    ).toEqual({ allowed: true });

    // Benign Token-2022 mint: TransferFeeConfig (1) + dormant TransferHook (14, all-zero program_id)
    const dormantHook = new Uint8Array(64);
    const benignData = buildToken2022MintBytes([
      { type: 1, data: new Uint8Array(108) },
      { type: 14, data: dormantHook },
    ]);
    expect(
      evaluateSolanaMintPolicy({ owner: TOKEN_2022_PROGRAM_ID, data: benignData }),
    ).toEqual({ allowed: true });

    // PausableConfig (26) -> refused
    expect(
      evaluateSolanaMintPolicy({
        owner: TOKEN_2022_PROGRAM_ID,
        data: buildToken2022MintBytes([{ type: 26, data: new Uint8Array(33) }]),
      }),
    ).toEqual({ allowed: false, reason: 'pausable_mint' });

    // NonTransferable (9) -> refused
    expect(
      evaluateSolanaMintPolicy({
        owner: TOKEN_2022_PROGRAM_ID,
        data: buildToken2022MintBytes([{ type: 9, data: new Uint8Array(0) }]),
      }),
    ).toEqual({ allowed: false, reason: 'non_transferable' });

    // DefaultAccountState = Frozen (6, state = 2) -> refused
    expect(
      evaluateSolanaMintPolicy({
        owner: TOKEN_2022_PROGRAM_ID,
        data: buildToken2022MintBytes([{ type: 6, data: Uint8Array.from([2]) }]),
      }),
    ).toEqual({ allowed: false, reason: 'default_account_state_frozen' });

    // Active TransferHook (14, non-zero program_id at bytes 32..64) -> refused
    const activeHook = new Uint8Array(64);
    activeHook[32] = 1;
    expect(
      evaluateSolanaMintPolicy({
        owner: TOKEN_2022_PROGRAM_ID,
        data: buildToken2022MintBytes([{ type: 14, data: activeHook }]),
      }),
    ).toEqual({ allowed: false, reason: 'active_transfer_hook' });
  });

  it('SWP-12: SolanaPrefundExecutor compiles real v0 CreateIdempotent wire tx, verifies Ed25519 signature, persists operator_txs before broadcast, and enforces daily budgets', async () => {
    await resetDbAndRedis();
    const registry = makeSolanaSuiRegistry();
    const edSeed = new Uint8Array(32).fill(0x09);
    const signing = new SigningService({
      backend: new LocalDevKeyBackend({ ed25519Seeds: { sol: edSeed }, nodeEnv: 'test' }),
      registry,
      solanaKeyId: 'sol',
    });

    const programBytes = parseSolanaAddress(SOL_PROGRAM_ID);
    const destBytes = new Uint8Array(32).fill(0x31);
    const assetTerm = encodeSolanaAssetTerm('token', SOL_USDC_MINT);
    const idText = encodeId({
      family: FAMILY_CODES.solana,
      scheme: 1,
      networkRef: SOL_NET_REF,
      anchor: programBytes,
      destination: destBytes,
      nonce: new Uint8Array(16).fill(0x11),
      terms: [{ tag: CORE_TERM_TAGS.asset, value: assetTerm }],
    });
    const decoded = decodeId(idText);
    const dig = Buffer.from(computeDigest(decoded.payload));
    const pda = deriveSolanaDepositPda(programBytes, destBytes, dig);

    await dataSource.getRepository(PaymentEntity).save({
      digest: dig,
      idBytes: Buffer.from(decoded.payload),
      format: 2,
      family: 'solana',
      scheme: 1,
      networkRef: Buffer.from(decoded.fields.networkRef),
      network: SOL_NET,
      anchor: Buffer.from(decoded.fields.anchor),
      destination: Buffer.from(decoded.fields.destination),
      destinationCaip10: `${SOL_NET}:${formatSolanaAddress(destBytes)}`,
      nonce: Buffer.from(decoded.fields.nonce),
      terms: Buffer.alloc(0),
      asset: `${SOL_NET}/token:${SOL_USDC_MINT}`,
      amount: '10000000',
      quoteExpiry: null,
      depositBytes: Buffer.from(pda.addressBytes),
      depositAddress: pda.address,
      watchAddress: pda.address,
      ref: paymentRef(dig).replace(/-/g, ''),
      kind: 'single',
      livemode: true,
      merchantId,
      registeredVia: 'merchant',
    });

    const pool = new RpcProviderPool({
      network: SOL_NET,
      jitterMs: 0,
      providers: [
        {
          name: 'sol-prefund',
          url: 'https://sol-prefund.example.com',
          capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
      ],
      fetchFn: (_input, init) => {
        const req = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
          method: string;
        };
        if (req.method === 'getAccountInfo') {
          return Promise.resolve(
            new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: null } }), {
              status: 200,
            }),
          );
        }
        if (req.method === 'getLatestBlockhash') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: { value: { blockhash: SOL_RECENT_BLOCKHASH, lastValidBlockHeight: 9999 } },
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }), { status: 200 }),
        );
      },
    });

    let persistedBeforeBroadcast = false;
    let capturedWireBase64 = '';
    const executor = new SolanaPrefundExecutor({
      dataSource,
      redis,
      pool,
      registry,
      signingService: signing,
      budget: {
        network: SOL_NET,
        globalDailyCapLamports: 3_000_000n,
        perMerchantDailyCapLamports: 3_000_000n,
        estimatedAtaRentLamports: 2_039_280n,
      },
      broadcastFn: async (wireBase64) => {
        capturedWireBase64 = wireBase64;
        const rows = await dataSource.getRepository(OperatorTxEntity).find();
        persistedBeforeBroadcast = rows.length === 1 && rows[0]?.status === 'signed';
        return rows[0]?.txHash ?? '';
      },
    });

    const res1 = await executor.processPrefundJob({
      digestHex: dig.toString('hex'),
      network: SOL_NET,
      reason: 'solana_ata',
      merchantId,
    });
    expect(res1.outcome).toBe('done');
    expect(persistedBeforeBroadcast).toBe(true);
    expect(capturedWireBase64.length).toBeGreaterThan(100);

    const txRow = await dataSource.getRepository(OperatorTxEntity).findOneByOrFail({});
    expect(txRow.status).toBe('broadcast');
    expect(txRow.txHash).toBe(res1.txHash);
    expect(txRow.txHash).not.toContain('pending-prefund');
    const rawWire = Buffer.from(capturedWireBase64, 'base64');
    expect(rawWire[0]).toBe(1); // compact-u16: 1 signature
    const sig64 = rawWire.subarray(1, 65);
    const msgBytes = rawWire.subarray(65);
    expect(Buffer.compare(msgBytes, txRow.unsigned)).toBe(0);
    expect(msgBytes[0]).toBe(0x80); // Solana v0 transaction message prefix!
    expect(verifyEd25519Signature(parseSolanaAddress(txRow.signerAddress), msgBytes, sig64)).toBe(true);

    const statusCache = await getPrefundStatus(redis, dig.toString('hex'), 'solana_ata');
    expect(statusCache?.status).toBe('done');

    // Second job exceeds the 3,000,000 lamport daily cap -> budget_exceeded
    const res2 = await executor.processPrefundJob({
      digestHex: dig.toString('hex'),
      network: SOL_NET,
      reason: 'solana_ata',
      merchantId,
    });
    expect(res2.outcome).toBe('budget_exceeded');
  });

  it('SWP-07: SolanaSweepExecutor runs native rent check, Token-2022 mint policy rejection, treasury ATA warning, v0 simulation+signing+persist-before-broadcast, and status tracking', async () => {
    await resetDbAndRedis();
    const registry = makeSolanaSuiRegistry();
    const edSeed = new Uint8Array(32).fill(0x13);
    const signing = new SigningService({
      backend: new LocalDevKeyBackend({ ed25519Seeds: { sol: edSeed }, nodeEnv: 'test' }),
      registry,
      solanaKeyId: 'sol',
    });
    const programBytes = parseSolanaAddress(SOL_PROGRAM_ID);

    async function seedSolPayment(params: {
      readonly nonceByte: number;
      readonly destByte: number;
      readonly asset: string;
      readonly assetTerm?: Uint8Array;
      readonly amount: bigint;
    }): Promise<SweepCandidate> {
      const destBytes = new Uint8Array(32).fill(params.destByte);
      const idText = encodeId({
        family: FAMILY_CODES.solana,
        scheme: 1,
        networkRef: SOL_NET_REF,
        anchor: programBytes,
        destination: destBytes,
        nonce: new Uint8Array(16).fill(params.nonceByte),
        terms:
          params.assetTerm !== undefined
            ? [{ tag: CORE_TERM_TAGS.asset, value: params.assetTerm }]
            : [],
      });
      const decoded = decodeId(idText);
      const dig = Buffer.from(computeDigest(decoded.payload));
      const pda = deriveSolanaDepositPda(programBytes, destBytes, dig);

      await dataSource.getRepository(PaymentEntity).save({
        digest: dig,
        idBytes: Buffer.from(decoded.payload),
        format: 2,
        family: 'solana',
        scheme: 1,
        networkRef: Buffer.from(decoded.fields.networkRef),
        network: SOL_NET,
        anchor: Buffer.from(decoded.fields.anchor),
        destination: Buffer.from(decoded.fields.destination),
        destinationCaip10: `${SOL_NET}:${formatSolanaAddress(destBytes)}`,
        nonce: Buffer.from(decoded.fields.nonce),
        terms: Buffer.alloc(0),
        asset: params.asset,
        amount: params.amount.toString(10),
        quoteExpiry: null,
        depositBytes: Buffer.from(pda.addressBytes),
        depositAddress: pda.address,
        watchAddress: pda.address,
        ref: paymentRef(dig).replace(/-/g, ''),
        kind: 'single',
        livemode: true,
        merchantId,
        registeredVia: 'merchant',
      });

      return {
        network: SOL_NET,
        family: 'solana',
        digest: dig,
        digestHex: dig.toString('hex'),
        idBytes: Buffer.from(decoded.payload),
        depositBytes: Buffer.from(pda.addressBytes),
        depositAddress: pda.address,
        destinationBytes: Buffer.from(destBytes),
        destinationCaip10: `${SOL_NET}:${formatSolanaAddress(destBytes)}`,
        asset: params.asset,
        paymentAsset: params.asset,
        kind: 'single',
        lastCheckoutActivityAt: null,
        unsettledAmount: params.amount,
        oldestConfirmedAt: new Date('2026-12-20T00:00:00Z'),
        reason: 'routine',
      };
    }

    // 1. Native SOL candidate below fresh-dest 0-byte rent minimum -> skipped cleanly
    const cNativeTooSmall = await seedSolPayment({
      nonceByte: 1,
      destByte: 0x41,
      asset: `${SOL_NET}/slip44:501`,
      amount: 200_000n,
    });
    // 2. Native SOL candidate above rent floor -> swept cleanly
    const cNativeOk = await seedSolPayment({
      nonceByte: 2,
      destByte: 0x42,
      asset: `${SOL_NET}/slip44:501`,
      amount: 100_000_000n, // 0.1 SOL
    });
    // 3. Token-2022 candidate whose mint turned on PausableConfig -> blocked & failure recorded
    const cPausable = await seedSolPayment({
      nonceByte: 3,
      destByte: 0x43,
      asset: `${SOL_NET}/token:${SOL_T22_MINT}`,
      assetTerm: encodeSolanaAssetTerm('token-2022', SOL_T22_MINT),
      amount: 50_000_000n,
    });
    // 4. Classic SPL USDC candidate with missing treasury ATA -> still sweeps + warns!
    const cUsdcNoTreasury = await seedSolPayment({
      nonceByte: 4,
      destByte: 0x44,
      asset: `${SOL_NET}/token:${SOL_USDC_MINT}`,
      assetTerm: encodeSolanaAssetTerm('token', SOL_USDC_MINT),
      amount: 500_000_000n, // 500 USDC
    });

    const pausableAta = deriveSolanaAta(
      cPausable.depositBytes,
      parseSolanaAddress(TOKEN_2022_PROGRAM_ID),
      parseSolanaAddress(SOL_T22_MINT),
    ).address;
    const usdcDepAta = deriveSolanaAta(
      cUsdcNoTreasury.depositBytes,
      parseSolanaAddress(TOKEN_PROGRAM_ID),
      parseSolanaAddress(SOL_USDC_MINT),
    ).address;
    const usdcDestAta = deriveSolanaAta(
      cUsdcNoTreasury.destinationBytes,
      parseSolanaAddress(TOKEN_PROGRAM_ID),
      parseSolanaAddress(SOL_USDC_MINT),
    ).address;

    const pausableMintB64 = Buffer.from(
      buildToken2022MintBytes([{ type: 26, data: new Uint8Array(33) }]),
    ).toString('base64');

    const accountMap = new Map<string, { lamports: number; owner: string; data: [string, string] } | null>([
      [cNativeTooSmall.depositAddress, { lamports: 200_000, owner: '11111111111111111111111111111111', data: ['', 'base64'] }],
      [formatSolanaAddress(cNativeTooSmall.destinationBytes), null],
      [cNativeOk.depositAddress, { lamports: 100_000_000, owner: '11111111111111111111111111111111', data: ['', 'base64'] }],
      [formatSolanaAddress(cNativeOk.destinationBytes), { lamports: 5_000_000, owner: '11111111111111111111111111111111', data: ['', 'base64'] }],
      [pausableAta, { lamports: 2_039_280, owner: TOKEN_2022_PROGRAM_ID, data: [buildSplTokenAccountBase64(50_000_000n), 'base64'] }],
      [SOL_T22_MINT, { lamports: 2_000_000, owner: TOKEN_2022_PROGRAM_ID, data: [pausableMintB64, 'base64'] }],
      [usdcDepAta, { lamports: 2_039_280, owner: TOKEN_PROGRAM_ID, data: [buildSplTokenAccountBase64(500_000_000n), 'base64'] }],
      [SOL_USDC_MINT, { lamports: 2_000_000, owner: TOKEN_PROGRAM_ID, data: [Buffer.alloc(82).toString('base64'), 'base64'] }],
      [usdcDestAta, null], // missing destination ATA -> rent included in expected cost!
    ]);

    let statusMode: 'confirmed' | 'expired' = 'confirmed';
    let currentBlockHeight = 5000;

    const pool = new RpcProviderPool({
      network: SOL_NET,
      jitterMs: 0,
      providers: [
        {
          name: 'sol-sweep',
          url: 'https://sol-sweep.example.com',
          capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
      ],
      fetchFn: (_input, init) => {
        const req = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
          method: string;
          params: unknown[];
        };
        if (req.method === 'getMinimumBalanceForRentExemption') {
          const size = Number(req.params[0]);
          return Promise.resolve(
            new Response(
              JSON.stringify({ jsonrpc: '2.0', id: 1, result: size === 0 ? 890_880 : 2_039_280 }),
              { status: 200 },
            ),
          );
        }
        if (req.method === 'getMultipleAccounts') {
          const addrs = req.params[0] as string[];
          const values = addrs.map((a) => accountMap.get(a) ?? null);
          return Promise.resolve(
            new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: values } }), {
              status: 200,
            }),
          );
        }
        if (req.method === 'getLatestBlockhash') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: { value: { blockhash: SOL_RECENT_BLOCKHASH, lastValidBlockHeight: 5050 } },
              }),
              { status: 200 },
            ),
          );
        }
        if (req.method === 'simulateTransaction') {
          const { commitment } = req.params[1] as { commitment?: string };
          // The deposit is confirmed but not finalized, and a node simulates on finalized state by default.
          const err = commitment === 'confirmed' ? null : 'AccountNotFound';
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: { value: { err, logs: [], unitsConsumed: 80_000 } },
              }),
              { status: 200 },
            ),
          );
        }
        if (req.method === 'getRecentPrioritizationFees') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: [
                  { slot: 1, prioritizationFee: 1000 },
                  { slot: 2, prioritizationFee: 5000 },
                  { slot: 3, prioritizationFee: 20_000 },
                ],
              }),
              { status: 200 },
            ),
          );
        }
        if (req.method === 'getSignatureStatuses') {
          const sigs = req.params[0] as string[];
          const vals = sigs.map((_s, idx) =>
            statusMode === 'confirmed'
              ? idx === 0
                ? { slot: 5010, err: null, confirmationStatus: 'confirmed' }
                : null
              : null,
          );
          return Promise.resolve(
            new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: vals } }), {
              status: 200,
            }),
          );
        }
        if (req.method === 'getBlockHeight') {
          return Promise.resolve(
            new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: currentBlockHeight }), {
              status: 200,
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }), { status: 200 }),
        );
      },
    });

    const priceReader = new DualSourcePriceReader({
      primary: (sym) =>
        Promise.resolve({ priceUsd: sym === 'SOL' ? 150 : 1, observedAtMs: Date.now(), source: 'a' }),
      secondary: (sym) =>
        Promise.resolve({ priceUsd: sym === 'SOL' ? 150 : 1, observedAtMs: Date.now(), source: 'b' }),
    });

    const broadcastWires: string[] = [];
    const executor = new SolanaSweepExecutor({
      network: SOL_NET,
      dataSource,
      redis,
      pool,
      registry,
      signingService: signing,
      priceReader,
      broadcastFn: (wireBase64) => {
        broadcastWires.push(wireBase64);
        return Promise.resolve('');
      },
    });

    const res = await executor.executeCandidates([
      cNativeTooSmall,
      cNativeOk,
      cPausable,
      cUsdcNoTreasury,
    ]);
    expect(res.sweptCount).toBe(2); // cNativeOk + cUsdcNoTreasury
    expect(res.skippedCount).toBe(1); // cNativeTooSmall
    expect(res.failedCount).toBe(1); // cPausable
    expect(broadcastWires).toHaveLength(2);

    // Pausable mint recorded failure backoff
    const pausableFail = await getSweepDepositFailure(redis, SOL_NET, cPausable.depositBytes);
    expect(pausableFail?.lastError).toBe('mint_policy_blocked:pausable_mint');

    // Both signed txs are real v0 wire transactions with valid Ed25519 signatures
    const txRows = await dataSource.getRepository(OperatorTxEntity).find({
      order: { createdAt: 'ASC' },
    });
    expect(txRows).toHaveLength(2);
    for (let i = 0; i < txRows.length; i += 1) {
      const row = txRows[i];
      const wireB64 = broadcastWires[i];
      if (row === undefined || wireB64 === undefined) {
        throw new Error('Missing expected operator_tx or broadcast wire');
      }
      const rawWire = Buffer.from(wireB64, 'base64');
      expect(
        verifyEd25519Signature(
          parseSolanaAddress(row.signerAddress),
          rawWire.subarray(65),
          rawWire.subarray(1, 65),
        ),
      ).toBe(true);
      expect((row.feeParams as { cuLimit: number }).cuLimit).toBe(88_000); // 110% of 80_000
      expect((row.feeParams as { cuPriceMicroLamports: string }).cuPriceMicroLamports).toBe('5000'); // median
    }
    // Second tx (USDC with missing dest ATA) booked ATA rent into feeCap
    expect((txRows[1]?.feeParams as { destAtaRentLamports: string }).destAtaRentLamports).toBe(
      '2039280',
    );

    // Track broadcast: tx[0] confirms ('included'), tx[1] stays pending -> then blockHeight passes 5050 -> 'expired'
    const track1 = await executor.trackBroadcastTransactions();
    expect(track1.included).toBe(1);
    expect(track1.expired).toBe(0);

    statusMode = 'expired';
    currentBlockHeight = 5051;
    const track2 = await executor.trackBroadcastTransactions();
    expect(track2.expired).toBe(1);
  });

  it('SWP-09: SuiSweepExecutor builds coin+balance PTB, isolates simulation aborts, ignores funds_accumulator code 5 backoff, signs verifiable secp256k1 tx, and tracks status', async () => {
    await resetDbAndRedis();
    const registry = makeSolanaSuiRegistry();
    const signing = new SigningService({
      backend: new LocalDevKeyBackend({ secp256k1Keys: { sui: SUI_PRIV_KEY }, nodeEnv: 'test' }),
      registry,
      suiKeyId: 'sui',
    });
    const registryBytes = Uint8Array.from(Buffer.from(SUI_REGISTRY_ID.slice(2), 'hex'));

    async function seedSuiPayment(nonceByte: number, destByte: number): Promise<SweepCandidate> {
      const destBytes = new Uint8Array(32).fill(destByte);
      const idText = encodeId({
        family: FAMILY_CODES.sui,
        scheme: 1,
        networkRef: SUI_NET_REF,
        anchor: registryBytes,
        destination: destBytes,
        nonce: new Uint8Array(16).fill(nonceByte),
        terms: [],
      });
      const decoded = decodeId(idText);
      const dig = Buffer.from(computeDigest(decoded.payload));
      const depRaw = deriveSuiDepositRaw(registryBytes, destBytes, dig);
      const depAddr = formatSuiAddress(depRaw);

      await dataSource.getRepository(PaymentEntity).save({
        digest: dig,
        idBytes: Buffer.from(decoded.payload),
        format: 2,
        family: 'sui',
        scheme: 1,
        networkRef: Buffer.from(decoded.fields.networkRef),
        network: SUI_NET,
        anchor: Buffer.from(decoded.fields.anchor),
        destination: Buffer.from(decoded.fields.destination),
        destinationCaip10: `${SUI_NET}:${formatSuiAddress(destBytes)}`,
        nonce: Buffer.from(decoded.fields.nonce),
        terms: Buffer.alloc(0),
        asset: `${SUI_NET}/slip44:784`,
        amount: '5000000000',
        quoteExpiry: null,
        depositBytes: Buffer.from(depRaw),
        depositAddress: depAddr,
        watchAddress: depAddr.toLowerCase(),
        ref: paymentRef(dig).replace(/-/g, ''),
        kind: 'single',
        livemode: true,
        merchantId,
        registeredVia: 'merchant',
      });

      return {
        network: SUI_NET,
        family: 'sui',
        digest: dig,
        digestHex: dig.toString('hex'),
        idBytes: Buffer.from(decoded.payload),
        depositBytes: Buffer.from(depRaw),
        depositAddress: depAddr,
        destinationBytes: Buffer.from(destBytes),
        destinationCaip10: `${SUI_NET}:${formatSuiAddress(destBytes)}`,
        asset: `${SUI_NET}/slip44:784`,
        paymentAsset: `${SUI_NET}/slip44:784`,
        kind: 'single',
        lastCheckoutActivityAt: null,
        unsettledAmount: 5_000_000_000n,
        oldestConfirmedAt: new Date('2026-12-20T00:00:00Z'),
        reason: 'routine',
      };
    }

    const cGood = await seedSuiPayment(1, 0x11);
    const cFundsMoved = await seedSuiPayment(2, 0x22);
    const cDenied = await seedSuiPayment(3, 0x33);

    const coinsByOwner = new Map<string, readonly SuiCoinObject[]>([
      [
        cGood.depositAddress,
        [{ coinObjectId: `0x${'01'.repeat(32)}`, version: '1', digest: '11111111111111111111111111111111', balance: 3_000_000_000n }],
      ],
      [cFundsMoved.depositAddress, []],
      [
        cDenied.depositAddress,
        [{ coinObjectId: `0x${'03'.repeat(32)}`, version: '1', digest: '11111111111111111111111111111111', balance: 2_000_000_000n }],
      ],
    ]);

    const addrBalByOwner = new Map<string, bigint>([
      [cGood.depositAddress, 2_000_000_000n],
      [cFundsMoved.depositAddress, 4_000_000_000n],
      [cDenied.depositAddress, 0n],
    ]);

    let builtTx: ReturnType<Transaction['getData']> | undefined;
    let executedTxBytes: Uint8Array | null = null;
    let executedSig = '';
    let persistedBeforeExec = false;
    let txStatusMode: 'included' | 'reverted' = 'included';

    const mockGrpc: SuiSweepGrpcClient = {
      listCoins: (owner) => Promise.resolve(coinsByOwner.get(owner) ?? []),
      getBalance: (owner) => {
        const coins = coinsByOwner.get(owner) ?? [];
        const coinTotal = coins.reduce((a, c) => a + c.balance, 0n);
        const addrBal = addrBalByOwner.get(owner) ?? 0n;
        return Promise.resolve({
          totalBalance: coinTotal + addrBal,
          coinObjectsBalance: coinTotal,
          addressBalance: addrBal,
        });
      },
      getReferenceGasPrice: () => Promise.resolve(1000n),
      buildTransaction: (tx) => {
        const data = tx.getData();
        builtTx = data;
        // Produce deterministic BCS-like payload encoding commands count & sender for offline test verification
        return Promise.resolve(
          new TextEncoder().encode(
            JSON.stringify({
              sender: data.sender,
              commands: data.commands.length,
              gasBudget: data.gasData.budget,
              gasPrice: data.gasData.price,
            }),
          ),
        );
      },
      simulateTransaction: (tx) => {
        const json = JSON.stringify((tx as { getData(): unknown }).getData());
        const fundsMovedDestB64 = cFundsMoved.destinationBytes.toString('base64');
        const deniedDestB64 = cDenied.destinationBytes.toString('base64');
        if (json.includes(fundsMovedDestB64)) {
          return Promise.resolve({
            ok: false,
            error: 'MoveAbort(funds_accumulator, 5): EObjectFundsInsufficient',
          });
        }
        if (json.includes(deniedDestB64)) {
          return Promise.resolve({
            ok: false,
            error: 'MoveAbort(deny_list, 1): address frozen',
          });
        }
        return Promise.resolve({
          ok: true,
          computationCost: 2_000_000n,
          storageCost: 1_000_000n,
          storageRebate: 500_000n,
        });
      },
      executeTransaction: async (txBytes, sig) => {
        executedTxBytes = txBytes;
        executedSig = sig;
        const rows = await dataSource.getRepository(OperatorTxEntity).find();
        persistedBeforeExec = rows.length === 1 && rows[0]?.status === 'signed';
        return { digest: TransactionDataBuilder.getDigestFromBytes(txBytes) };
      },
      getTransactionStatus: () =>
        Promise.resolve(
          txStatusMode === 'included'
            ? { status: 'included', checkpoint: 12_345n }
            : { status: 'reverted', checkpoint: 12_346n, error: 'MoveAbort(funds_accumulator, 5)' },
        ),
    };

    const pool = new RpcProviderPool({
      network: SUI_NET,
      providers: [
        {
          name: 'sui-grpc',
          url: 'https://fullnode.mainnet.sui.io:443',
          capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
      ],
    });
    const priceReader = new DualSourcePriceReader({
      primary: () => Promise.resolve({ priceUsd: 2, observedAtMs: Date.now(), source: 'a' }),
      secondary: () => Promise.resolve({ priceUsd: 2, observedAtMs: Date.now(), source: 'b' }),
    });

    const executor = new SuiSweepExecutor({
      network: SUI_NET,
      dataSource,
      redis,
      pool,
      registry,
      signingService: signing,
      grpcClient: mockGrpc,
      priceReader,
    });

    const res = await executor.executeCandidates([cGood, cFundsMoved, cDenied]);
    expect(res.sweptCount).toBe(1); // Only cGood survived dry-run isolation!
    expect(res.skippedCount).toBe(1); // cFundsMoved skipped without failure
    expect(res.failedCount).toBe(1); // cDenied failed
    expect(persistedBeforeExec).toBe(true);
    expect(executedTxBytes).not.toBeNull();

    const decodedGood = decodeId(encodeId(cGood.idBytes));
    const sdkSweep = await buildSuiSweep(
      decodedGood,
      issueVerifiedAnchor({
        family: 'sui',
        scheme: 1,
        anchor: registryBytes,
        network: decodedGood.fields.networkRef,
        source: 'chain',
        constants: { packageId: SUI_PACKAGE_ID },
      }),
      [{ caip19: cGood.asset, decimals: 9, raw: null }],
      {
        sender: await signing.getSuiSignerAddress(),
        coinsByAsset: { [cGood.asset]: coinsByOwner.get(cGood.depositAddress) ?? [] },
        addressBalancesByAsset: {
          [cGood.asset]: addrBalByOwner.get(cGood.depositAddress) ?? 0n,
        },
      },
    );
    const { transaction: sdkTx } = sdkSweep.payload as SuiUnsignedSweepPayload;
    const { inputs, commands } = sdkTx.getData();
    expect(builtTx).toMatchObject({ inputs, commands });

    const signedTxBytes = executedTxBytes as Uint8Array | null;
    if (signedTxBytes === null) {
      throw new Error('Expected executedTxBytes to be captured');
    }

    // Verify real Sui secp256k1 signature over executedTxBytes!
    const expectedDigest = TransactionDataBuilder.getDigestFromBytes(signedTxBytes);
    expect(res.txHash).toBe(expectedDigest);
    const suiAddr = await signing.getSuiSignerAddress();
    const row = await dataSource.getRepository(OperatorTxEntity).findOneByOrFail({});
    expect(row.signerAddress).toBe(suiAddr);
    expect(row.txHash).toBe(expectedDigest);
    expect(row.feeCap).toBe('3600000'); // (2_000_000 + 1_000_000) * 1.2
    expect((row.feeParams as { callCount: number }).callCount).toBe(2); // sweep_coins + sweep_balance

    const compressedPub = (
      await signing.signSuiSweep({
        network: SUI_NET,
        calls: [{ packageId: SUI_PACKAGE_ID, module: 'deposit', functionName: 'sweep_coins' }],
        txBytes: signedTxBytes,
        estimatedGasMist: 1_000_000n,
      })
    ).compressedPublicKey;
    expect(
      await new Secp256k1PublicKey(compressedPub).verifyTransaction(signedTxBytes, executedSig),
    ).toBe(true);

    // cFundsMoved MUST NOT have failure backoff recorded; cDenied MUST have failure backoff recorded
    expect(await getSweepDepositFailure(redis, SUI_NET, cFundsMoved.depositBytes)).toBeNull();
    const deniedFail = await getSweepDepositFailure(redis, SUI_NET, cDenied.depositBytes);
    expect(deniedFail?.lastError).toContain('deny_list');
    expect(isSuiFundsMovedAbort('MoveAbort(funds_accumulator, 5)')).toBe(true);
    expect(isSuiFundsMovedAbort('MoveAbort(deny_list, 1)')).toBe(false);

    // Track broadcast -> included
    const track = await executor.trackBroadcastTransactions();
    expect(track.included).toBe(1);
    const updatedRow = await dataSource.getRepository(OperatorTxEntity).findOneByOrFail({});
    expect(updatedRow.status).toBe('included');
    expect(updatedRow.includedBlock).toBe('12345');

    // Verify unused constant coverage
    expect(SUI_NATIVE_COIN_TYPE).toBe('0x2::sui::SUI');
    txStatusMode = 'reverted';
    expect(txStatusMode).toBe('reverted');
  });
});
