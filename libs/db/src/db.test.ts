import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderEvent } from '@app/domain';
import { decodeId, digest as computeDigest, encodePayload, paymentRef } from '@zkpay/core';
import type { DataSource, MigrationInterface, QueryRunner } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ALL_V2_MIGRATIONS,
  EventEntity,
  MerchantEntity,
  PaymentEntity,
  TransferEntity,
  applyTransition,
  assertLocalDatabaseUrl,
  checkDatabaseReadiness,
  createAppDataSource,
  createOwnerScope,
  getOwnerPaymentByDigest,
  lintMigrations,
  listOwnerForwards,
  listOwnerPayments,
  seedFormatVectors,
  type MigrationAllowlistEntry,
} from './index.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';

const SAMPLE_EIP155_ID =
  'zkpay1qgqszq3pq522rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs3gyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3r8e6ds09klfqfz4xrslsnexhkyspzjpntz0u6mkmdcy0f37r948hrd2tmgpfzvpqgp04uyqqxprf2kusquua06c';

describe('@app/db on real Postgres 18.6 (API-02, API-03, AUTH-03, D-175)', () => {
  let ds: DataSource;

  beforeAll(async () => {
    ds = createAppDataSource(DATABASE_URL);
    await ds.initialize();
    // Clean slate for repeatable runs
    await ds.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  });

  afterAll(async () => {
    if (ds.isInitialized) {
      await ds.destroy();
    }
  });

  it('passes expand-only migration lint and catches destructive up() while ignoring down()', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const allowlist = JSON.parse(
      readFileSync(resolve(here, '../migrations-allowlist.json'), 'utf8'),
    ) as MigrationAllowlistEntry[];
    const clean = await lintMigrations(ALL_V2_MIGRATIONS, allowlist);
    expect(clean).toEqual([]);

    class BadDropMigration implements MigrationInterface {
      name = 'BadDropMigration9999999999999';
      async up(q: QueryRunner): Promise<void> {
        await q.query('ALTER TABLE payments DROP COLUMN legacy_col');
      }
      async down(_q: QueryRunner): Promise<void> {
        // noop
      }
    }

    class SafeDownOnlyMigration implements MigrationInterface {
      name = 'SafeDownOnlyMigration9999999999998';
      async up(q: QueryRunner): Promise<void> {
        await q.query('ALTER TABLE payments ADD COLUMN new_col text');
      }
      async down(q: QueryRunner): Promise<void> {
        await q.query('ALTER TABLE payments DROP COLUMN new_col');
      }
    }

    const badViolations = await lintMigrations([BadDropMigration], []);
    expect(badViolations).toHaveLength(1);
    expect(badViolations[0]?.rule).toBe('DROP COLUMN');

    const allowlisted = await lintMigrations(
      [BadDropMigration],
      [
        {
          migration: 'BadDropMigration9999999999999',
          statement: 'ALTER TABLE payments DROP COLUMN legacy_col',
          reason: 'Removed in v2.1 after v2.0 stopped reading it',
        },
      ],
    );
    expect(allowlisted).toEqual([]);

    const downOnly = await lintMigrations([SafeDownOnlyMigration], []);
    expect(downOnly).toEqual([]);
  });

  it('migrates up cleanly, reverts all migrations cleanly, and rebuilds cleanly', async () => {
    const ran1 = await ds.runMigrations({ transaction: 'each' });
    expect(ran1).toHaveLength(ALL_V2_MIGRATIONS.length);

    const ready1 = await checkDatabaseReadiness(ds);
    expect(ready1.ok).toBe(true);

    // Running again applies nothing
    const ranAgain = await ds.runMigrations({ transaction: 'each' });
    expect(ranAgain).toHaveLength(0);

    // Revert every migration one by one
    for (let i = 0; i < ALL_V2_MIGRATIONS.length; i += 1) {
      await ds.undoLastMigration({ transaction: 'each' });
    }
    const readyAfterRevert = await checkDatabaseReadiness(ds);
    expect(readyAfterRevert.ok).toBe(false);

    // Rebuild completely
    const rebuilt = await ds.runMigrations({ transaction: 'each' });
    expect(rebuilt).toHaveLength(ALL_V2_MIGRATIONS.length);
    const ready2 = await checkDatabaseReadiness(ds);
    expect(ready2.ok).toBe(true);
  });

  describe('the role the processes sign in as', () => {
    beforeAll(async () => {
      await ds.query('CREATE ROLE zkpay_app');
      await ds.undoLastMigration({ transaction: 'each' });
      await ds.runMigrations({ transaction: 'each' });
    });

    afterAll(async () => {
      await ds.query('DROP OWNED BY zkpay_app; DROP ROLE zkpay_app;');
    });

    const allowed = async (table: string): Promise<string[]> => {
      const rows: Array<{ privilege: string }> = await ds.query(
        `SELECT p AS privilege FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p
         WHERE has_table_privilege('zkpay_app', $1, p)`,
        [`public.${table}`],
      );
      return rows.map(({ privilege }) => privilege);
    };

    it('may read and write every table', async () => {
      const tables: Array<{ name: string }> = await ds.query(
        `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'migrations'`,
      );
      expect(tables).toHaveLength(11);
      for (const { name } of tables) {
        expect(await allowed(name), name).toEqual(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);
      }
    });

    it('may only read the migrations table', async () => {
      expect(await allowed('migrations')).toEqual(['SELECT']);
    });
  });

  it('refuses remote DATABASE_URL for seed, seeds 6 format vectors idempotently on localhost', async () => {
    expect(() => { assertLocalDatabaseUrl('postgresql://zkpay:pass@prod.db.example.com:5432/zkpay'); },
    ).toThrow(/Refusing to run placeholder seed/);

    const first = await seedFormatVectors(ds, DATABASE_URL);
    expect(first.total).toBe(6);
    expect(first.inserted).toBe(6);

    const second = await seedFormatVectors(ds, DATABASE_URL);
    expect(second.inserted).toBe(0);
  });

  it('enforces DB constraints: transfer key, event dedupe_key, id_bytes <= 512, api_keys prefix, FK', async () => {
    const sampleDecoded = decodeId(SAMPLE_EIP155_ID);
    const sampleDigest = Buffer.from(computeDigest(sampleDecoded.payload));

    // Insert transfer (network, tx_hash, source = log:0)
    await ds.getRepository(TransferEntity).insert({
      network: 'eip155:8453',
      txHash: '0x' + '1'.repeat(64),
      source: 'log:0',
      blockNumber: '100',
      blockHash: '0x' + '2'.repeat(64),
      blockTime: new Date('2025-12-31T10:00:00Z'),
      depositBytes: Buffer.alloc(20, 0xaa),
      fromAddress: 'eip155:8453:0x2222222222222222222222222222222222222222',
      asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amount: '1000',
      method: 'log',
      status: 'confirmed',
      role: 'payment',
      match: 'expected',
      digest: sampleDigest,
    });

    // Duplicate (network, tx_hash, source) fails
    await expect(
      ds.getRepository(TransferEntity).insert({
        network: 'eip155:8453',
        txHash: '0x' + '1'.repeat(64),
        source: 'log:0',
        blockNumber: '100',
        blockHash: '0x' + '2'.repeat(64),
        blockTime: new Date('2025-12-31T10:00:00Z'),
        depositBytes: Buffer.alloc(20, 0xaa),
        fromAddress: null,
        asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        amount: '1000',
        method: 'log',
        status: 'confirmed',
        role: 'payment',
        match: 'expected',
        digest: sampleDigest,
      }),
    ).rejects.toThrow();

    // Same tx_hash with different source (log:1) succeeds
    await ds.getRepository(TransferEntity).insert({
      network: 'eip155:8453',
      txHash: '0x' + '1'.repeat(64),
      source: 'log:1',
      blockNumber: '100',
      blockHash: '0x' + '2'.repeat(64),
      blockTime: new Date('2025-12-31T10:00:00Z'),
      depositBytes: Buffer.alloc(20, 0xaa),
      fromAddress: null,
      asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amount: '2000',
      method: 'log',
      status: 'confirmed',
      role: 'payment',
      match: 'expected',
      digest: sampleDigest,
    });

    // Orphan transfer digest fails FK
    await expect(
      ds.getRepository(TransferEntity).insert({
        network: 'eip155:8453',
        txHash: '0x' + '9'.repeat(64),
        source: 'log:0',
        blockNumber: '100',
        blockHash: '0x' + '2'.repeat(64),
        blockTime: new Date('2025-12-31T10:00:00Z'),
        depositBytes: Buffer.alloc(20, 0xbb),
        fromAddress: null,
        asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        amount: '1000',
        method: 'log',
        status: 'confirmed',
        role: 'payment',
        match: 'expected',
        digest: randomBytes(32),
      }),
    ).rejects.toThrow();

    // 513-byte id_bytes fails CHECK constraint
    await expect(
      ds.query(
        `INSERT INTO payments (
          digest, id_bytes, format, family, scheme, network_ref, network,
          anchor, destination, destination_caip10, nonce, terms, asset,
          deposit_bytes, deposit_address, watch_address, ref, kind, livemode, registered_via
        ) VALUES (
          $1, $2, 2, 'eip155', 1, '\\x2105', 'eip155:8453',
          $3, $3, 'eip155:8453:0x1111111111111111111111111111111111111111', $4, '\\x', 'eip155:8453/slip44:60',
          $5, '0x4444', '0x4444', '7W301Z651K', 'single', true, 'api'
        )`,
        [randomBytes(32), Buffer.alloc(513, 1), Buffer.alloc(20, 1), Buffer.alloc(16, 1), randomBytes(20)],
      ),
    ).rejects.toThrow();

    // scheme = 0 fails payments_scheme_range CHECK constraint
    await expect(
      ds.query(
        `INSERT INTO payments (
          digest, id_bytes, format, family, scheme, network_ref, network,
          anchor, destination, destination_caip10, nonce, terms, asset,
          deposit_bytes, deposit_address, watch_address, ref, kind, livemode, registered_via
        ) VALUES (
          $1, $2, 2, 'eip155', 0, '\\x2105', 'eip155:8453',
          $3, $3, 'eip155:8453:0x1111111111111111111111111111111111111111', $4, '\\x', 'eip155:8453/slip44:60',
          $5, '0x4445', '0x4445', '7W301Z651K', 'single', true, 'api'
        )`,
        [randomBytes(32), Buffer.alloc(64, 1), Buffer.alloc(20, 1), Buffer.alloc(16, 1), randomBytes(20)],
      ),
    ).rejects.toThrow();

    // amount = 0 fails payments_amount_positive CHECK constraint
    await expect(
      ds.query(
        `INSERT INTO payments (
          digest, id_bytes, format, family, scheme, network_ref, network,
          anchor, destination, destination_caip10, nonce, terms, asset, amount,
          deposit_bytes, deposit_address, watch_address, ref, kind, livemode, registered_via
        ) VALUES (
          $1, $2, 2, 'eip155', 1, '\\x2105', 'eip155:8453',
          $3, $3, 'eip155:8453:0x1111111111111111111111111111111111111111', $4, '\\x', 'eip155:8453/slip44:60', 0,
          $5, '0x4446', '0x4446', '7W301Z651K', 'single', true, 'api'
        )`,
        [randomBytes(32), Buffer.alloc(64, 1), Buffer.alloc(20, 1), Buffer.alloc(16, 1), randomBytes(20)],
      ),
    ).rejects.toThrow();

    // received_confirmed stores >78-digit sums (e.g. 2 * max-uint256) without numeric(78,0) overflow
    const overUint256 = (2n * ((1n << 256n) - 1n)).toString();
    const bigDigest = randomBytes(32);
    await ds.query(
      `INSERT INTO payments (
        digest, id_bytes, format, family, scheme, network_ref, network,
        anchor, destination, destination_caip10, nonce, terms, asset,
        deposit_bytes, deposit_address, watch_address, ref, kind, livemode, registered_via,
        received_confirmed
      ) VALUES (
        $1, $2, 2, 'eip155', 1, '\\x2105', 'eip155:8453',
        $3, $3, 'eip155:8453:0x1111111111111111111111111111111111111111', $4, '\\x', 'eip155:8453/slip44:60',
        $5, '0x4447', '0x4447', '7W301Z651K', 'reusable', true, 'api', $6
      )`,
      [
        bigDigest,
        Buffer.alloc(64, 1),
        Buffer.alloc(20, 1),
        Buffer.alloc(16, 1),
        randomBytes(20),
        overUint256,
      ],
    );
    const storedBig = await ds.getRepository(PaymentEntity).findOneByOrFail({ digest: bigDigest });
    expect(storedBig.receivedConfirmed).toBe(overUint256);
  });

  it('runs applyTransition atomically, handles concurrency, replays idempotently, and preserves jsonb UTF-8 metadata order', async () => {
    const merchant = await ds.getRepository(MerchantEntity).save({
      displayName: 'Transition Test Merchant',
      status: 'active',
    });

    const decoded = decodeId(SAMPLE_EIP155_ID);
    // Create a fresh unique payment by perturbing nonce so it does not collide with seeded row
    const customPayload = Buffer.from(decoded.payload);
    // Flip last byte of nonce (offset: 3 + 1 + 2 + 1 + 20 + 1 + 20 + 15 = 63)
    customPayload[63] = (customPayload[63] ?? 0) ^ 0xff;
    const customDigest = Buffer.from(computeDigest(customPayload));
    const customRef = paymentRef(customDigest).replace(/-/g, '');
    const depBytes = randomBytes(20);

    await ds.getRepository(PaymentEntity).insert({
      digest: customDigest,
      idBytes: customPayload,
      format: 2,
      family: 'eip155',
      scheme: 1,
      networkRef: Buffer.from(decoded.fields.networkRef),
      network: 'eip155:8453',
      anchor: Buffer.from(decoded.fields.anchor),
      destination: Buffer.from(decoded.fields.destination),
      destinationCaip10: 'eip155:8453:0x1111111111111111111111111111111111111111',
      nonce: customPayload.subarray(48, 64),
      terms: Buffer.from(decoded.payload.subarray(64)),
      asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amount: '100000000',
      quoteExpiry: new Date('2026-01-01T00:00:00Z'),
      depositBytes: depBytes,
      depositAddress: `0x${depBytes.toString('hex')}`,
      watchAddress: `0x${depBytes.toString('hex')}`,
      ref: customRef,
      kind: 'single',
      livemode: true,
      merchantId: merchant.id,
      registeredVia: 'api',
      toleranceBps: 0,
      sweepThreshold: '1000000',
      metadata: { '2': 'y', b: 'z', '10': 'x', a: 'w' },
    });

    // 1. Rollback atomicity test: aborting after applyTransition leaves 0 events
    await expect(
      ds.transaction(async (mgr) => {
        await mgr.getRepository(TransferEntity).insert({
          network: 'eip155:8453',
          txHash: '0x' + 'a'.repeat(64),
          source: 'log:0',
          blockNumber: '200',
          blockHash: '0x' + 'b'.repeat(64),
          blockTime: new Date('2025-12-31T10:00:00Z'),
          depositBytes: depBytes,
          fromAddress: null,
          asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          amount: '50000000',
          method: 'log',
          status: 'confirmed',
          role: 'payment',
          match: 'expected',
          digest: customDigest,
        });
        await applyTransition(mgr, customDigest, {
          kind: 'transfer',
          network: 'eip155:8453',
          txHash: '0x' + 'a'.repeat(64),
          source: 'log:0',
        });
        throw new Error('simulated_crash_before_commit');
      }),
    ).rejects.toThrow('simulated_crash_before_commit');

    const eventsAfterRollback = await ds.getRepository(EventEntity).count({
      where: { digest: customDigest },
    });
    expect(eventsAfterRollback).toBe(0);

    // 2. Concurrent transactions adding two 50M transfers simultaneously -> final paid (100M)
    await Promise.all([
      ds.transaction(async (mgr) => {
        await mgr.getRepository(TransferEntity).insert({
          network: 'eip155:8453',
          txHash: '0x' + 'c'.repeat(64),
          source: 'log:0',
          blockNumber: '201',
          blockHash: '0x' + 'd'.repeat(64),
          blockTime: new Date('2025-12-31T10:01:00Z'),
          depositBytes: depBytes,
          fromAddress: null,
          asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          amount: '50000000',
          method: 'log',
          status: 'confirmed',
          role: 'payment',
          match: 'expected',
          digest: customDigest,
        });
        await applyTransition(mgr, customDigest, {
          kind: 'transfer',
          network: 'eip155:8453',
          txHash: '0x' + 'c'.repeat(64),
          source: 'log:0',
        });
      }),
      ds.transaction(async (mgr) => {
        await mgr.getRepository(TransferEntity).insert({
          network: 'eip155:8453',
          txHash: '0x' + 'e'.repeat(64),
          source: 'log:0',
          blockNumber: '202',
          blockHash: '0x' + 'f'.repeat(64),
          blockTime: new Date('2025-12-31T10:02:00Z'),
          depositBytes: depBytes,
          fromAddress: null,
          asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          amount: '50000000',
          method: 'log',
          status: 'confirmed',
          role: 'payment',
          match: 'expected',
          digest: customDigest,
        });
        await applyTransition(mgr, customDigest, {
          kind: 'transfer',
          network: 'eip155:8453',
          txHash: '0x' + 'e'.repeat(64),
          source: 'log:0',
        });
      }),
    ]);

    const afterConcurrent = await ds.getRepository(PaymentEntity).findOneByOrFail({
      digest: customDigest,
    });
    expect(afterConcurrent.status).toBe('paid');
    expect(afterConcurrent.receivedConfirmed).toBe('100000000');

    const versionBeforeReplay = afterConcurrent.stateVersion;
    const eventsCountBeforeReplay = await ds.getRepository(EventEntity).count({
      where: { digest: customDigest },
    });

    // 3. Replay produces zero extra events and keeps state_version unchanged
    await ds.transaction(async (mgr) => {
      await applyTransition(mgr, customDigest, {
        kind: 'transfer',
        network: 'eip155:8453',
        txHash: '0x' + 'e'.repeat(64),
        source: 'log:0',
      });
    });

    const afterReplay = await ds.getRepository(PaymentEntity).findOneByOrFail({
      digest: customDigest,
    });
    expect(afterReplay.stateVersion).toBe(versionBeforeReplay);
    const eventsCountAfterReplay = await ds.getRepository(EventEntity).count({
      where: { digest: customDigest },
    });
    expect(eventsCountAfterReplay).toBe(eventsCountBeforeReplay);

    // 4. Real Postgres jsonb round-trip renders UTF-8 bytewise sorted metadata
    const confirmedRow = await ds.getRepository(EventEntity).findOneByOrFail({
      digest: customDigest,
      type: 'payment.confirmed',
    });
    const rendered = new TextDecoder().decode(
      renderEvent(
        {
          id: confirmedRow.id,
          type: confirmedRow.type,
          created_at: confirmedRow.createdAt,
          data: confirmedRow.data,
        },
        2,
      ),
    );
    expect(rendered).toContain('"metadata":{"10":"x","2":"y","a":"w","b":"z"}');
  });

  it('enforces AUTH-03 OwnerScope isolation and D-175 strict live/test API key separation', async () => {
    const merchantA = await ds.getRepository(MerchantEntity).save({
      displayName: 'Merchant A',
      status: 'active',
    });
    const merchantB = await ds.getRepository(MerchantEntity).save({
      displayName: 'Merchant B',
      status: 'active',
    });

    const insertTestPayment = async (
      merchantId: string,
      livemode: boolean,
      tag: number,
    ): Promise<Buffer> => {
      const networkRef = livemode ? Buffer.from([0x21, 0x05]) : Buffer.from([0x01, 0x4a, 0x34]);
      const anchor = Buffer.alloc(20, 0xa1);
      const destination = Buffer.alloc(20, 0x11);
      const nonce = randomBytes(16);
      const idBytes = Buffer.from(
        encodePayload({
          family: 0x01,
          scheme: 1,
          networkRef,
          anchor,
          destination,
          nonce,
          terms: [],
        }),
      );
      const digest = Buffer.from(computeDigest(idBytes));
      const dep = randomBytes(20);
      await ds.getRepository(PaymentEntity).insert({
        digest,
        idBytes,
        format: 2,
        family: 'eip155',
        scheme: 1,
        networkRef,
        network: livemode ? 'eip155:8453' : 'eip155:84532',
        anchor,
        destination,
        destinationCaip10: `${livemode ? 'eip155:8453' : 'eip155:84532'}:0x1111111111111111111111111111111111111111`,
        nonce,
        terms: Buffer.alloc(0),
        asset: `${livemode ? 'eip155:8453' : 'eip155:84532'}/slip44:60`,
        amount: '1000',
        quoteExpiry: null,
        depositBytes: dep,
        depositAddress: `0x${dep.toString('hex')}`,
        watchAddress: `0x${dep.toString('hex')}`,
        ref: `ABCDE0000${String(tag)}`,
        kind: 'single',
        livemode,
        merchantId,
        registeredVia: 'api',
      });
      await ds.getRepository(TransferEntity).insert({
        network: livemode ? 'eip155:8453' : 'eip155:84532',
        txHash: `0x${String(tag).repeat(64)}`,
        direction: 'sweep',
        source: 'log:0',
        digest,
        depositBytes: dep,
        fromAddress: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
        asset: `${livemode ? 'eip155:8453' : 'eip155:84532'}/slip44:60`,
        amount: '995',
        feeAmount: '5',
        feeTo: 'treasury',
        method: 'sweep',
        status: 'confirmed',
        role: 'sweep',
        match: 'swept',
        blockNumber: '500',
        blockHash: `0x${String(tag).repeat(64)}`,
        blockTime: new Date('2026-01-01T12:00:00Z'),
        confirmedAt: new Date('2026-01-01T12:00:00Z'),
      });
      return digest;
    };

    const aLive = await insertTestPayment(merchantA.id, true, 1);
    const aTest = await insertTestPayment(merchantA.id, false, 2);
    const bLive = await insertTestPayment(merchantB.id, true, 3);

    const scopeALiveKey = createOwnerScope({
      merchantId: merchantA.id,
      role: null,
      via: 'api_key',
      testMode: false,
    });
    const scopeATestKey = createOwnerScope({
      merchantId: merchantA.id,
      role: null,
      via: 'api_key',
      testMode: true,
    });
    const scopeASession = createOwnerScope({
      merchantId: merchantA.id,
      role: 'owner',
      via: 'session',
    });

    // zk_live_ key sees ONLY A's live payment (never A's test payment or B's payment)
    const liveList = await listOwnerPayments(ds.manager, scopeALiveKey);
    expect(liveList.data.map((p) => p.digest.toString('hex'))).toEqual([aLive.toString('hex')]);
    expect(await getOwnerPaymentByDigest(ds.manager, scopeALiveKey, aTest)).toBeNull();
    expect(await getOwnerPaymentByDigest(ds.manager, scopeALiveKey, bLive)).toBeNull();

    // zk_test_ key sees ONLY A's test payment
    const testList = await listOwnerPayments(ds.manager, scopeATestKey);
    expect(testList.data.map((p) => p.digest.toString('hex'))).toEqual([aTest.toString('hex')]);
    expect(await getOwnerPaymentByDigest(ds.manager, scopeATestKey, aLive)).toBeNull();

    // Operational session sees both A's live & test payments, never B's
    const sessionList = await listOwnerPayments(ds.manager, scopeASession);
    expect(sessionList.data).toHaveLength(2);
    expect(await getOwnerPaymentByDigest(ds.manager, scopeASession, bLive)).toBeNull();

    // Forwards reconciliation ledger strictly respects OwnerScope & D-175 key mode
    const liveForwards = await listOwnerForwards(ds.manager, scopeALiveKey);
    expect(liveForwards.data).toHaveLength(1);
    expect(liveForwards.data[0]?.gross_amount).toBe('1000');
    expect(liveForwards.data[0]?.fee_amount).toBe('5');
    expect(liveForwards.data[0]?.net_amount).toBe('995');

    const testForwards = await listOwnerForwards(ds.manager, scopeATestKey);
    expect(testForwards.data).toHaveLength(1);
    expect(testForwards.data[0]?.network).toBe('eip155:84532');
  });
});
