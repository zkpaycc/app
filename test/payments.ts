import { randomBytes } from 'node:crypto';
import { PaymentEntity, TransferEntity, applyTransitions, createAppDataSource } from '@app/db';
import { decodeId, digest as digestOf, paymentRef } from '@zkpay/core';
import type { DataSource } from 'typeorm';

const SAMPLE_ID =
  'zkpay1qgqszq3pq522rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs3gyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3r8e6ds09klfqfz4xrslsnexhkyspzjpntz0u6mkmdcy0f37r948hrd2tmgpfzvpqgp04uyqqxprf2kusquua06c';
const NONCE_OFFSET = 48;
const NONCE_LENGTH = 16;

export const NETWORK = 'eip155:8453';
export const USDC = `${NETWORK}/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`;
export const ETH = `${NETWORK}/slip44:60`;

/** Opens the test database with nothing in it but the current schema. */
export async function openEmptyDatabase(): Promise<DataSource> {
  const url =
    process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
  const dataSource = createAppDataSource(url);
  await dataSource.initialize();
  await dataSource.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await dataSource.runMigrations();
  return dataSource;
}

/** Registers a payment of 100 with a threshold of 20 and an id of its own. */
export async function insertPayment(
  dataSource: DataSource,
  change: Partial<PaymentEntity> = {},
): Promise<PaymentEntity> {
  const { fields, payload: samplePayload } = decodeId(SAMPLE_ID);
  const payload = Buffer.from(samplePayload);
  payload.set(randomBytes(NONCE_LENGTH), NONCE_OFFSET);
  const digest = Buffer.from(digestOf(payload));
  const depositBytes = randomBytes(20);
  const depositAddress = `0x${depositBytes.toString('hex')}`;
  const payments = dataSource.getRepository(PaymentEntity);
  await payments.insert({
    digest,
    idBytes: payload,
    family: 'eip155',
    scheme: fields.scheme,
    networkRef: Buffer.from(fields.networkRef),
    network: NETWORK,
    anchor: Buffer.from(fields.anchor),
    destination: Buffer.from(fields.destination),
    destinationCaip10: `${NETWORK}:0x${Buffer.from(fields.destination).toString('hex')}`,
    nonce: Buffer.from(fields.nonce),
    terms: payload.subarray(NONCE_OFFSET + NONCE_LENGTH),
    asset: USDC,
    amount: '100',
    depositBytes,
    depositAddress,
    watchAddress: depositAddress,
    ref: paymentRef(digest).replace('-', ''),
    kind: 'single',
    livemode: true,
    registeredVia: 'anonymous',
    sweepThreshold: '20',
    ...change,
  });
  return payments.findOneByOrFail({ digest });
}

/** A final transfer of 100 to the payment's deposit. */
export function arrivalAt(
  { digest, depositBytes, asset }: PaymentEntity,
  change: Partial<TransferEntity> = {},
): Partial<TransferEntity> {
  return {
    network: NETWORK,
    txHash: `0x${randomBytes(32).toString('hex')}`,
    source: 'log:0',
    direction: 'in',
    blockNumber: '1000',
    blockHash: `0x${'b'.repeat(64)}`,
    blockTime: new Date('2026-01-01T00:00:00Z'),
    depositBytes,
    asset,
    amount: '100',
    method: 'log',
    status: 'confirmed',
    match: 'expected',
    digest,
    ...change,
  };
}

/** A final sweep that forwarded 100, of which 1 is the fee. */
export function sweepOf(
  payment: PaymentEntity,
  change: Partial<TransferEntity> = {},
): Partial<TransferEntity> {
  return arrivalAt(payment, {
    direction: 'sweep',
    match: 'swept',
    amount: '99',
    feeAmount: '1',
    blockNumber: '1001',
    ...change,
  });
}

/** Saves transfers of one payment and moves the payment on, as the monitor does for a block. */
export async function recordTransfers(
  dataSource: DataSource,
  payment: PaymentEntity,
  ...transfers: readonly Partial<TransferEntity>[]
): Promise<void> {
  await dataSource.transaction(async (manager) => {
    const saved = await manager
      .getRepository(TransferEntity)
      .save(transfers.map((transfer) => ({ ...transfer })), { chunk: 1_000 });
    await applyTransitions(manager, [payment.digest], saved);
  });
}
