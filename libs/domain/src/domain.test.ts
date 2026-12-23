import { keccak_256 } from '@noble/hashes/sha3.js';
import { describe, expect, it } from 'vitest';
import {
  MAX_RFC3339_EPOCH_SECONDS,
  MAX_WEBHOOK_BODY_BYTES,
  WebhookBodyTooLargeError,
  buildPaymentEventData,
  computeState,
  extractRawTermsBytes,
  formatUtcSeconds,
  getFamilySpec,
  hashClientIp,
  hashSecretForGuard,
  parseApiConfig,
  parseRelayConfig,
  parseSweeperConfig,
  renderEvent,
  serializePayerProjection,
  type PaymentIdentity,
  type StateSettlementRow,
  type StateTransferRow,
  type StoredPaymentState,
} from './index.js';

const EXPECTED_GOLDEN_BODY =
  '{"object":"event","id":"evt_01KDSYWEJRNZNVM0JSY01JJQXD","type":"payment.confirmed","version":2,"created_at":"2025-12-31T10:22:31Z","data":{"payment":{"id":"zkpay1qgqszq3pq522rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs3gyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3r8e6ds09klfqfz4xrslsnexhkyspzjpntz0u6mkmdcy0f37r948hrd2tmgpfzvpqgp04uyqqxprf2kusquua06c","digest":"3f0600fcc50ceefd8f341971433bba95c028b157c678c103e8af2fc4e8466437","ref":"7W301-Z651K","scheme":"eip155/1","network":"eip155:8453","anchor":"eip155:8453:0xA1A1a1a1A1A1A1A1A1a1a1a1a1a1A1A1a1A1a1a1","destination":"eip155:8453:0x1111111111111111111111111111111111111111","deposit_address":"0x3333333333333333333333333333333333333333","asset":"eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","amount":"100000000","quote_expiry":"2026-01-01T00:00:00Z","kind":"single","livemode":true,"status":"paid","amount_status":"paid","settlement_status":"none","destination_retired_at":null,"tolerance_bps":100,"received":{"confirmed":"100000000","pending":"0"},"transfers":[{"network":"eip155:8453","tx_hash":"0x5e1d3a76fbf824220eafc8c79ad578ad2b67d01b0c2425e2ac88d8e1ab5e6e2c","source":"log:12","asset":"eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","amount":"100000000","from":"eip155:8453:0x2222222222222222222222222222222222222222","status":"confirmed","confirmations":12,"confirmations_required":12,"block_number":"40211455","block_time":"2025-12-31T10:22:07Z","match":"expected"}],"settlements":[],"exceptions":[],"metadata":{"cart":"4411"},"redirect_url":"https://shop.example/thanks/4411","order":null,"created_at":"2025-12-31T10:00:00Z","sequence":3},"transfer":{"network":"eip155:8453","tx_hash":"0x5e1d3a76fbf824220eafc8c79ad578ad2b67d01b0c2425e2ac88d8e1ab5e6e2c","source":"log:12","asset":"eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","amount":"100000000","from":"eip155:8453:0x2222222222222222222222222222222222222222","status":"confirmed","confirmations":12,"confirmations_required":12,"block_number":"40211455","block_time":"2025-12-31T10:22:07Z","match":"expected"}}}';

const EXPECTED_GOLDEN_BODY_HASH =
  '0xf2da176c42c24cd1d26c3265b7da22a331136aa18c577c777d426c681b27a650';

function makeGoldenProjection() {
  return serializePayerProjection(
    {
      idText:
        'zkpay1qgqszq3pq522rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs3gyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3r8e6ds09klfqfz4xrslsnexhkyspzjpntz0u6mkmdcy0f37r948hrd2tmgpfzvpqgp04uyqqxprf2kusquua06c',
      digestHex: '3f0600fcc50ceefd8f341971433bba95c028b157c678c103e8af2fc4e8466437',
      ref: '7W301Z651K',
      scheme: 'eip155/1',
      network: 'eip155:8453',
      anchorCaip10: 'eip155:8453:0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
      destinationCaip10: 'eip155:8453:0x1111111111111111111111111111111111111111',
      depositAddress: '0x3333333333333333333333333333333333333333',
      asset: 'eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
      amount: 100_000_000n,
      quoteExpiry: new Date('2026-01-01T00:00:00Z'),
      kind: 'single',
      livemode: true,
      status: 'paid',
      amountStatus: 'paid',
      settlementStatus: 'none',
      destinationRetiredAt: null,
      toleranceBps: 100,
      receivedConfirmed: 100_000_000n,
      receivedPending: 0n,
      exceptions: [],
      metadata: { cart: '4411' },
      redirectUrl: 'https://shop.example/thanks/4411',
      orderHandle: null,
      createdAt: new Date('2025-12-31T10:00:00.987Z'),
    },
    [
      {
        network: 'eip155:8453',
        txHash: '0x5E1D3A76FBF824220EAFC8C79AD578AD2B67D01B0C2425E2AC88D8E1AB5E6E2C',
        source: 'log:12',
        asset: 'eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        amount: 100_000_000n,
        fromAddress: 'eip155:8453:0x2222222222222222222222222222222222222222',
        status: 'confirmed',
        confirmations: 12,
        confirmationsRequired: 12,
        blockNumber: 40_211_455n,
        blockTime: new Date('2025-12-31T10:22:07.456Z'),
        role: 'payment',
        match: 'expected',
      },
    ],
    [],
  );
}

describe('@app/domain webhook renderer & projection (WH-01)', () => {
  it('renders the exact 2,051-byte golden example body with exact keccak256 hash', () => {
    const proj = makeGoldenProjection();
    const trigger = proj.transfers[0];
    expect(trigger).toBeDefined();
    const data = buildPaymentEventData(proj, 3, {
      ...(trigger !== undefined ? { transfer: trigger } : {}),
    });

    const bytes = renderEvent(
      {
        id: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD',
        type: 'payment.confirmed',
        created_at: new Date('2025-12-31T10:22:31.123456Z'),
        data,
      },
      2,
    );

    expect(bytes.length).toBe(2051);
    expect(new TextDecoder().decode(bytes)).toBe(EXPECTED_GOLDEN_BODY);
    const hash = `0x${Buffer.from(keccak_256(bytes)).toString('hex')}`;
    expect(hash).toBe(EXPECTED_GOLDEN_BODY_HASH);

    // Deterministic repeat renders identical bytes
    const bytes2 = renderEvent(
      {
        id: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD',
        type: 'payment.confirmed',
        created_at: '2025-12-31T10:22:31Z',
        data,
      },
      2,
    );
    expect(Buffer.from(bytes2).equals(Buffer.from(bytes))).toBe(true);
  });

  it('orders integer-like metadata keys strictly by UTF-8 bytes, never JS integer hoisting', () => {
    const proj = makeGoldenProjection();
    const data = buildPaymentEventData(
      { ...proj, metadata: { '2': 'y', b: 'z', '10': 'x', a: 'w' } },
      1,
    );
    const json = new TextDecoder().decode(
      renderEvent(
        {
          id: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD',
          type: 'payment.confirmed',
          created_at: '2025-12-31T10:22:31Z',
          data,
        },
        2,
      ),
    );
    expect(json).toContain('"metadata":{"10":"x","2":"y","a":"w","b":"z"}');
  });

  it('caps transfers to newest 20 ascending while preserving oldest triggering transfer', () => {
    const base = makeGoldenProjection();
    const transfers = Array.from({ length: 25 }, (_, i) => ({
      network: 'eip155:8453',
      tx_hash: `0x${String(i).padStart(64, '0')}`,
      source: `log:${String(i + 1)}`,
      asset: base.asset,
      amount: '1000',
      from: null,
      status: 'confirmed',
      confirmations: 12,
      confirmations_required: 12,
      block_number: String(100 + i),
      block_time: `2025-12-31T10:00:${String(i).padStart(2, '0')}Z`,
      match: 'expected',
    }));

    const oldest = transfers[0];
    expect(oldest).toBeDefined();
    const data = buildPaymentEventData({ ...base, transfers }, 25, {
      ...(oldest !== undefined ? { transfer: oldest } : {}),
    });

    expect(data.payment.transfers).toHaveLength(20);
    expect(data.payment.transfers[0]?.source).toBe('log:6');
    expect(data.payment.transfers[19]?.source).toBe('log:25');
    expect(data.transfer?.source).toBe('log:1');
  });

  it('throws WebhookBodyTooLargeError when rendered body exceeds 65,536 bytes', () => {
    const proj = makeGoldenProjection();
    const huge = 'a'.repeat(MAX_WEBHOOK_BODY_BYTES);
    const data = buildPaymentEventData({ ...proj, metadata: { blob: huge } }, 1);
    expect(() =>
      renderEvent(
        {
          id: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD',
          type: 'payment.confirmed',
          created_at: '2025-12-31T10:22:31Z',
          data,
        },
        2,
      ),
    ).toThrow(WebhookBodyTooLargeError);
  });
});

describe('@app/domain payment state machine (API-03)', () => {
  const basePayment: PaymentIdentity = {
    digestHex: '3f0600fcc50ceefd8f341971433bba95c028b157c678c103e8af2fc4e8466437',
    network: 'eip155:8453',
    kind: 'single',
    asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    amount: 100_000_000n,
    quoteExpiry: new Date('2026-01-01T00:00:00Z'),
    toleranceBps: 100, // L = 99_000_000
    sweepThreshold: 5_000_000n,
  };

  const initialState: StoredPaymentState = {
    status: 'waiting',
    amountStatus: 'waiting',
    settlementStatus: 'none',
    exceptions: [],
    stateVersion: 0,
  };

  const mkTx = (overrides: Partial<StateTransferRow> = {}): StateTransferRow => ({
    network: basePayment.network,
    txHash: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    source: 'log:0',
    asset: basePayment.asset,
    amount: 100_000_000n,
    status: 'confirmed',
    role: 'payment',
    match: 'expected',
    blockNumber: 100n,
    blockTime: new Date('2025-12-31T23:59:59Z'),
    ...overrides,
  });

  const mkSettlement = (overrides: Partial<StateSettlementRow> = {}): StateSettlementRow => ({
    network: basePayment.network,
    txHash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    source: 'log:0',
    asset: basePayment.asset,
    kind: 'swept',
    merchantAmount: 99_500_000n,
    feeAmount: 500_000n,
    blockNumber: 110n,
    ...overrides,
  });

  it('handles waiting -> seen -> confirming -> waiting on reorg drop', () => {
    const seen = computeState(
      { payment: basePayment, transfers: [mkTx({ status: 'detected' })], settlements: [], sweepsInFlight: 0 },
      initialState,
    );
    expect(seen.status).toBe('seen');
    expect(seen.receivedPending).toBe(100_000_000n);
    expect(seen.events.map((e) => e.type)).toEqual(['payment.seen']);

    const confirming = computeState(
      { payment: basePayment, transfers: [mkTx({ status: 'confirming' })], settlements: [], sweepsInFlight: 0 },
      { ...initialState, status: 'seen', amountStatus: 'seen', stateVersion: 1 },
    );
    expect(confirming.status).toBe('confirming');
    expect(confirming.events.some((e) => e.type === 'payment.state_changed')).toBe(true);

    const dropped = computeState(
      { payment: basePayment, transfers: [mkTx({ status: 'dropped' })], settlements: [], sweepsInFlight: 0 },
      { ...initialState, status: 'confirming', amountStatus: 'confirming', stateVersion: 2 },
    );
    expect(dropped.status).toBe('waiting');
    expect(dropped.receivedPending).toBe(0n);
  });

  it('enforces exact tolerance edges (C = L - 1 -> partial, C = L -> paid_within_tolerance, t=0)', () => {
    const partial = computeState(
      { payment: basePayment, transfers: [mkTx({ amount: 98_999_999n })], settlements: [], sweepsInFlight: 0 },
      initialState,
    );
    expect(partial.status).toBe('partial');
    expect(partial.events.map((e) => e.type)).toContain('payment.partial');

    const within = computeState(
      { payment: basePayment, transfers: [mkTx({ amount: 99_000_000n })], settlements: [], sweepsInFlight: 0 },
      initialState,
    );
    expect(within.status).toBe('paid_within_tolerance');
    expect(within.events.map((e) => e.type)).toContain('payment.confirmed');

    const zeroTol = computeState(
      {
        payment: { ...basePayment, toleranceBps: 0 },
        transfers: [mkTx({ amount: 99_999_999n })],
        settlements: [],
        sweepsInFlight: 0,
      },
      initialState,
    );
    expect(zeroTol.status).toBe('partial');
  });

  it('transitions directly waiting -> below_minimum with internal state_changed only', () => {
    const out = computeState(
      { payment: basePayment, transfers: [mkTx({ amount: 1_000_000n })], settlements: [], sweepsInFlight: 0 },
      initialState,
    );
    expect(out.status).toBe('below_minimum');
    expect(out.exceptions).toContain('below_minimum');
    expect(out.events.some((e) => e.type === 'payment.partial')).toBe(false);
    expect(out.events.some((e) => e.type === 'payment.state_changed')).toBe(true);
  });

  it('treats block_time == quote_expiry as on-time and +1s as late + overpaid together', () => {
    const exactBoundary = computeState(
      {
        payment: basePayment,
        transfers: [mkTx({ blockTime: new Date('2026-01-01T00:00:00Z') })],
        settlements: [],
        sweepsInFlight: 0,
      },
      initialState,
    );
    expect(exactBoundary.status).toBe('paid');

    const lateOverpaid = computeState(
      {
        payment: basePayment,
        transfers: [
          mkTx({
            amount: 120_000_000n,
            blockTime: new Date('2026-01-01T00:00:01Z'),
          }),
        ],
        settlements: [],
        sweepsInFlight: 0,
      },
      initialState,
    );
    expect(lateOverpaid.status).toBe('paid_late');
    expect(lateOverpaid.exceptions).toEqual(['late', 'overpaid']);
    expect(lateOverpaid.events.map((e) => e.type)).toContain('payment.confirmed');
    expect(lateOverpaid.events.map((e) => e.type)).toContain('payment.overpaid');
  });

  it('emits per-arrival payment.confirmed events for reusable ids', () => {
    const reusable: PaymentIdentity = { ...basePayment, kind: 'reusable', amount: null };
    const transfers = [
      mkTx({ txHash: '0x' + '1'.repeat(64), amount: 10_000_000n, blockNumber: 1n }),
      mkTx({ txHash: '0x' + '2'.repeat(64), amount: 20_000_000n, blockNumber: 2n }),
      mkTx({ txHash: '0x' + '3'.repeat(64), amount: 30_000_000n, blockNumber: 3n }),
    ];
    const out = computeState(
      { payment: reusable, transfers, settlements: [], sweepsInFlight: 0 },
      initialState,
    );
    expect(out.status).toBe('arrivals');
    const confirmedEvents = out.events.filter((e) => e.type === 'payment.confirmed');
    expect(confirmedEvents).toHaveLength(3);
    expect(new Set(confirmedEvents.map((e) => e.dedupeKey)).size).toBe(3);
  });

  it('handles deferred -> held overriding paid, then later swept -> forwarded', () => {
    const deferred = computeState(
      {
        payment: basePayment,
        transfers: [mkTx()],
        settlements: [mkSettlement({ kind: 'deferred', feeAmount: 0n, blockNumber: 110n })],
        sweepsInFlight: 0,
      },
      initialState,
    );
    expect(deferred.amountStatus).toBe('paid');
    expect(deferred.settlementStatus).toBe('held');
    expect(deferred.status).toBe('held');
    expect(deferred.events.map((e) => e.type)).toContain('payment.deferred');

    const recovered = computeState(
      {
        payment: basePayment,
        transfers: [mkTx()],
        settlements: [
          mkSettlement({ kind: 'deferred', feeAmount: 0n, blockNumber: 110n, source: 'log:0' }),
          mkSettlement({ kind: 'swept', blockNumber: 120n, source: 'log:1' }),
        ],
        sweepsInFlight: 0,
      },
      { ...initialState, status: 'held', amountStatus: 'paid', settlementStatus: 'held', stateVersion: 2 },
    );
    expect(recovered.settlementStatus).toBe('forwarded');
    expect(recovered.status).toBe('paid');
    expect(recovered.events.map((e) => e.type)).toContain('payment.forwarded');
  });

  it('ignores prefund and internal transfers completely', () => {
    const out = computeState(
      {
        payment: basePayment,
        transfers: [
          mkTx({ role: 'prefund', source: 'tx:prefund' }),
          mkTx({ role: 'internal', source: 'tx:internal' }),
        ],
        settlements: [],
        sweepsInFlight: 0,
      },
      initialState,
    );
    expect(out.status).toBe('waiting');
    expect(out.receivedConfirmed).toBe(0n);
    expect(out.events).toHaveLength(0);
  });
});

describe('@app/domain config & SEC-01 secret guard (API-01)', () => {
  const validApiEnv = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://zkpay:pass@db.internal:5432/zkpay',
    REDIS_URL: 'redis://redis.internal:6379',
    JWT_SECRET: 'b'.repeat(48),
    IP_HASH_PEPPER: 'c'.repeat(64),
  };

  it('refuses missing DATABASE_URL naming the variable', () => {
    expect(() =>
      parseApiConfig({
        REDIS_URL: 'redis://localhost:6379',
        JWT_SECRET: 'b'.repeat(48),
        IP_HASH_PEPPER: 'c'.repeat(64),
      }),
    ).toThrow(/DATABASE_URL/);
  });

  it('refuses REGISTRY_OVERRIDE_PATH and local-dev signer in production', () => {
    expect(() =>
      parseApiConfig({ ...validApiEnv, REGISTRY_OVERRIDE_PATH: '/tmp/custom.json' }),
    ).toThrow(/REGISTRY_OVERRIDE_PATH/);

    expect(() =>
      parseSweeperConfig({
        NODE_ENV: 'production',
        DATABASE_URL: validApiEnv.DATABASE_URL,
        REDIS_URL: validApiEnv.REDIS_URL,
        SIGNER_BACKEND: 'local-dev',
      }),
    ).toThrow(/SIGNER_BACKEND/);

    expect(() =>
      parseRelayConfig({
        NODE_ENV: 'production',
        DATABASE_URL: validApiEnv.DATABASE_URL,
        REDIS_URL: validApiEnv.REDIS_URL,
        SIGNER_BACKEND: 'kms',
        RELAY_ALLOW_HTTP_LOCALHOST: 'true',
      }),
    ).toThrow(/RELAY_ALLOW_HTTP_LOCALHOST/);
  });

  it('refuses known-example secrets in production by SHA-256 hash without storing plaintext', () => {
    const testBadSecret = 'simulated-burned-secret-value-at-least-32-chars!!';
    const hashSet = new Set([hashSecretForGuard(testBadSecret)]);
    expect(() =>
      parseApiConfig({ ...validApiEnv, JWT_SECRET: testBadSecret }, hashSet),
    ).toThrow(/known example or burned secret/);
  });
});

describe('@app/domain ID terms extraction, RFC 3339 bounds, and family asset helpers', () => {
  it('extracts raw TLV terms across standard, 0xff-escaped family, and 0xff+u16 length-prefixed payloads', () => {
    const terms = Uint8Array.from([0x02, 0x01, 0x05, 0x80, 0x02, 0xaa, 0xbb]);
    // Standard 1-byte family (0x01), scheme=1, 2B ref, 20B anchor, 20B dest, 16B nonce + terms
    const standard = Uint8Array.from([
      0x02,
      0x01,
      0x01,
      2,
      0x21,
      0x05,
      20,
      ...new Uint8Array(20).fill(0x11),
      20,
      ...new Uint8Array(20).fill(0x22),
      ...new Uint8Array(16).fill(0x33),
      ...terms,
    ]);
    expect(Buffer.from(extractRawTermsBytes(standard))).toEqual(Buffer.from(terms));

    // Escaped 2-byte family (0xff 0x01 0x00) + 260-byte destination using 0xff u16 length prefix
    const escaped = Uint8Array.from([
      0x02,
      0xff,
      0x01,
      0x00,
      0x01,
      1,
      0x01,
      4,
      0xaa,
      0xbb,
      0xcc,
      0xdd,
      0xff,
      0x01,
      0x04,
      ...new Uint8Array(260).fill(0x44),
      ...new Uint8Array(16).fill(0x55),
      ...terms,
    ]);
    expect(Buffer.from(extractRawTermsBytes(escaped))).toEqual(Buffer.from(terms));
  });

  it('enforces RFC 3339 year bounds in formatUtcSeconds', () => {
    expect(formatUtcSeconds(new Date(Number(MAX_RFC3339_EPOCH_SECONDS) * 1000))).toBe(
      '9999-12-31T23:59:59Z',
    );
    expect(() => formatUtcSeconds(new Date('10000-01-01T00:00:00Z'))).toThrow(RangeError);
    expect(() => formatUtcSeconds(new Date(Number.NaN))).toThrow(RangeError);
  });

  it('canonicalizes EIP-55 asset filters and enforces Solana SPL vs Token-2022 program prefix', () => {
    const evmSpec = getFamilySpec('eip155');
    expect(
      evmSpec?.canonicalizeAssetFilter?.(
        'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      ),
    ).toBe('eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913');

    const solSpec = getFamilySpec('solana');
    const splAssetTerm = Uint8Array.from([0x00, ...new Uint8Array(32).fill(0x11)]);
    const token2022AssetTerm = Uint8Array.from([0x01, ...new Uint8Array(32).fill(0x11)]);
    const classicSplReg = {
      id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      standard: 'spl',
      contract: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      tokenProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      decimals: 6,
      symbol: 'USDC',
      sweepThreshold: '100000',
    };
    const t22Reg = {
      ...classicSplReg,
      standard: 'token-2022',
      tokenProgram: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
    };
    expect(solSpec?.matchesRegistryAsset?.(splAssetTerm, classicSplReg)).toBe(true);
    expect(solSpec?.matchesRegistryAsset?.(token2022AssetTerm, classicSplReg)).toBe(false);
    expect(solSpec?.matchesRegistryAsset?.(token2022AssetTerm, t22Reg)).toBe(true);
    expect(solSpec?.matchesRegistryAsset?.(splAssetTerm, t22Reg)).toBe(false);
  });
});

describe('hashClientIp', () => {
  const hash = (ip: string): string => hashClientIp('ab'.repeat(32), ip).toString('hex');

  it('gives every address of one IPv6 /64 the same hash, however it is written', () => {
    expect(hash('2001:db8:1:2::1')).toBe(hash('2001:0DB8:1:2:ffff:0:0:9'));
    expect(hash('2001:db8:1:2::1')).not.toBe(hash('2001:db8:1:3::1'));
    expect(hash('2001:db8::1')).toBe(hash('2001:db8:0:0:5::'));
  });

  it('keeps IPv4 clients apart, also when written as IPv4-mapped IPv6', () => {
    expect(hash('192.0.2.1')).not.toBe(hash('192.0.2.2'));
    expect(hash('::ffff:192.0.2.1')).not.toBe(hash('::ffff:192.0.2.2'));
  });
});
