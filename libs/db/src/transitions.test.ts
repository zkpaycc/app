import { randomBytes } from 'node:crypto';
import { decodeId, digest as computeDigest, paymentRef } from '@zkpay/core';
import { Client } from 'pg';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EventEntity,
  MerchantEntity,
  PaymentEntity,
  TransferEntity,
  applyTransition,
  createAppDataSource,
} from './index.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';

const SAMPLE_ID =
  'zkpay1qgqszq3pq522rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs3gyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3r8e6ds09klfqfz4xrslsnexhkyspzjpntz0u6mkmdcy0f37r948hrd2tmgpfzvpqgp04uyqqxprf2kusquua06c';
const NETWORK = 'eip155:8453';
const ASSET = `${NETWORK}/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`;

describe('applyTransition for a reusable payment id', () => {
  let ds: DataSource;
  let payment: PaymentEntity;
  let listener: Client;
  let notifications = 0;

  beforeAll(async () => {
    ds = createAppDataSource(DATABASE_URL);
    await ds.initialize();
    await ds.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await ds.runMigrations();
    listener = new Client({ connectionString: DATABASE_URL });
    await listener.connect();
    listener.on('notification', () => {
      notifications += 1;
    });
    await listener.query('LISTEN zkpay_events');
  });

  afterAll(async () => {
    await listener.end();
    await ds.destroy();
  });

  beforeEach(async () => {
    const merchant = await ds
      .getRepository(MerchantEntity)
      .save({ displayName: 'Reusable', status: 'active' });
    payment = await insertReusablePayment(ds, merchant.id);
  });

  it('adds one event for a new arrival, carrying that arrival', async () => {
    await insertArrivals(ds, payment, 0, 3);
    await runTransition(ds, payment);

    await insertArrivals(ds, payment, 3, 1);
    await runTransition(ds, payment);

    const confirmed = await confirmedEvents(ds, payment);
    expect(confirmed.map(({ data }) => data['transfer'])).toMatchObject(
      [0, 1, 2, 3].map((index) => ({ tx_hash: txHashOf(index) })),
    );
  });

  it('adds nothing when it runs again', async () => {
    await insertArrivals(ds, payment, 0, 3);
    await runTransition(ds, payment);
    const before = await ds.getRepository(EventEntity).countBy({ digest: payment.digest });

    await runTransition(ds, payment);

    expect(await ds.getRepository(EventEntity).countBy({ digest: payment.digest })).toBe(before);
  });

  it('attaches the settlement to the event of a sweep', async () => {
    await insertArrivals(ds, payment, 0, 1);
    await insertArrivals(ds, payment, 1, 1, { direction: 'sweep', match: 'swept', feeAmount: '50000' });
    await runTransition(ds, payment);

    const forwarded = await ds
      .getRepository(EventEntity)
      .findOneByOrFail({ digest: payment.digest, type: 'payment.forwarded' });

    expect(forwarded.data['settlement']).toMatchObject({
      tx_hash: txHashOf(1),
      merchant_amount: '5000000',
      fee_amount: '50000',
    });
  });

  it('records a state change that has no event of its own', async () => {
    await insertArrivals(ds, payment, 0, 1);
    await runTransition(ds, payment);
    await ds.getRepository(PaymentEntity).update({ digest: payment.digest }, { exceptions: ['late'] });

    await runTransition(ds, payment);

    expect(
      await ds
        .getRepository(EventEntity)
        .countBy({ digest: payment.digest, type: 'payment.state_changed' }),
    ).toBe(1);
  });

  it('notifies listeners only when it adds an event', async () => {
    await insertArrivals(ds, payment, 0, 1);
    const notified = async (): Promise<boolean> => {
      const before = notifications;
      await runTransition(ds, payment);
      await listener.query('SELECT 1');
      return notifications > before;
    };

    expect(await notified()).toBe(true);
    expect(await notified()).toBe(false);
  });

  it('runs as many statements after hundreds of arrivals as after one', async () => {
    await insertArrivals(ds, payment, 0, 1);
    await runTransition(ds, payment);
    await insertArrivals(ds, payment, 1, 1);
    const early = await countTransitionStatements(ds, payment);

    await insertArrivals(ds, payment, 2, 300);
    await runTransition(ds, payment);
    await insertArrivals(ds, payment, 302, 1);
    const late = await countTransitionStatements(ds, payment);

    expect(late).toBe(early);
    expect(await confirmedEvents(ds, payment)).toHaveLength(303);
  });
});

async function runTransition(ds: DataSource, payment: PaymentEntity): Promise<void> {
  await ds.transaction((mgr) => applyTransition(mgr, payment.digest));
}

async function countTransitionStatements(ds: DataSource, payment: PaymentEntity): Promise<number> {
  const runner = ds.createQueryRunner();
  await runner.connect();
  const statements = vi.spyOn(runner, 'query');
  try {
    await runner.manager.transaction((mgr) => applyTransition(mgr, payment.digest));
    return statements.mock.calls.length;
  } finally {
    await runner.release();
  }
}

function confirmedEvents(ds: DataSource, payment: PaymentEntity): Promise<EventEntity[]> {
  return ds.getRepository(EventEntity).find({
    where: { digest: payment.digest, type: 'payment.confirmed' },
    order: { seq: 'ASC' },
  });
}

function txHashOf(index: number): string {
  return `0x${index.toString(16).padStart(64, '0')}`;
}

async function insertArrivals(
  ds: DataSource,
  payment: PaymentEntity,
  first: number,
  count: number,
  overrides: Partial<TransferEntity> = {},
): Promise<void> {
  const rows = Array.from({ length: count }, (_, i) => ({
    network: NETWORK,
    txHash: txHashOf(first + i),
    source: `${payment.ref}:0`,
    blockNumber: String(1_000 + first + i),
    blockHash: `0x${'b'.repeat(64)}`,
    blockTime: new Date('2025-12-31T10:00:00Z'),
    depositBytes: payment.depositBytes,
    fromAddress: null,
    asset: ASSET,
    amount: '5000000',
    method: 'log',
    status: 'confirmed',
    confirmations: 12,
    confirmationsRequired: 12,
    role: 'payment',
    match: 'expected',
    digest: payment.digest,
    ...overrides,
  }));
  await ds.getRepository(TransferEntity).insert(rows);
}

async function insertReusablePayment(ds: DataSource, merchantId: string): Promise<PaymentEntity> {
  const { fields, payload: samplePayload } = decodeId(SAMPLE_ID);
  const payload = Buffer.from(samplePayload);
  payload.set(randomBytes(15), 49);
  const digest = Buffer.from(computeDigest(payload));
  const depositBytes = randomBytes(20);
  const depositAddress = `0x${depositBytes.toString('hex')}`;
  await ds.getRepository(PaymentEntity).insert({
    digest,
    idBytes: payload,
    format: 2,
    family: 'eip155',
    scheme: 1,
    networkRef: Buffer.from(fields.networkRef),
    network: NETWORK,
    anchor: Buffer.from(fields.anchor),
    destination: Buffer.from(fields.destination),
    destinationCaip10: `${NETWORK}:0x1111111111111111111111111111111111111111`,
    nonce: payload.subarray(48, 64),
    terms: payload.subarray(64),
    asset: ASSET,
    amount: null,
    quoteExpiry: null,
    depositBytes,
    depositAddress,
    watchAddress: depositAddress,
    ref: paymentRef(digest).replace(/-/g, ''),
    kind: 'reusable',
    livemode: true,
    merchantId,
    registeredVia: 'api',
    toleranceBps: 0,
    sweepThreshold: '1000000',
    metadata: {},
  });
  return ds.getRepository(PaymentEntity).findOneByOrFail({ digest });
}
