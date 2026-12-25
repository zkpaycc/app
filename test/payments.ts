import { randomBytes } from 'node:crypto';
import {
  PaymentEntity,
  TransferEntity,
  applyTransitions,
  createAppDataSource,
  type OperatorTxEntity,
} from '@app/db';
import { extractRawTermsBytes } from '@app/domain';
import { decodeId, digest as digestOf, encodeId, paymentRef } from '@zkpay/core';
import { createRegistryClient, getSnapshot, type Asset, type Snapshot } from '@zkpay/registry';
import { mintId } from '@zkpay/sdk/mint';
import type { DataSource } from 'typeorm';

const SAMPLE_ID =
  'zkpay1qgqszq3pq522rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs3gyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3r8e6ds09klfqfz4xrslsnexhkyspzjpntz0u6mkmdcy0f37r948hrd2tmgpfzvpqgp04uyqqxprf2kusquua06c';
const NONCE_OFFSET = 48;
const NONCE_LENGTH = 16;

export const NETWORK = 'eip155:8453';
export const USDC = `${NETWORK}/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`;
export const ETH = `${NETWORK}/slip44:60`;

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
  const payment = paymentOf(change);
  const payments = dataSource.getRepository(PaymentEntity);
  await payments.insert(payment);
  return payments.findOneByOrFail({ digest: payment.digest });
}

export function paymentOf(change: Partial<PaymentEntity> = {}) {
  const payload = Buffer.from(decodeId(SAMPLE_ID).payload);
  payload.set(randomBytes(NONCE_LENGTH), NONCE_OFFSET);
  const fields = fieldsOf(encodeId(payload));
  const depositBytes = randomBytes(20);
  const depositAddress = `0x${depositBytes.toString('hex')}`;
  return {
    ...fields,
    network: NETWORK,
    destinationCaip10: `${NETWORK}:0x${fields.destination.toString('hex')}`,
    asset: USDC,
    amount: '100',
    depositBytes,
    depositAddress,
    watchAddress: depositAddress,
    kind: 'single',
    livemode: true,
    registeredVia: 'anonymous',
    sweepThreshold: '20',
    ...change,
  };
}

export async function mintPayment(
  { id: asset, network }: Pick<Asset, 'id' | 'network'>,
  destination: string,
  snapshot: Snapshot = getSnapshot(),
): Promise<Partial<PaymentEntity>> {
  const { id, deposit } = await mintId({ network, asset }, { destination, snapshot });
  return {
    ...fieldsOf(id),
    network,
    destinationCaip10: `${network}:${destination}`,
    asset,
    amount: null,
    kind: 'reusable',
    livemode: createRegistryClient(snapshot).getNetwork(network)?.testnet === false,
    depositBytes: Buffer.from(deposit.raw),
    depositAddress: deposit.address,
    watchAddress: deposit.address,
  };
}

function fieldsOf(id: string) {
  const { familyName = '', fields, payload } = decodeId(id);
  const digest = Buffer.from(digestOf(payload));
  return {
    digest,
    idBytes: Buffer.from(payload),
    family: familyName,
    scheme: fields.scheme,
    networkRef: Buffer.from(fields.networkRef),
    anchor: Buffer.from(fields.anchor),
    destination: Buffer.from(fields.destination),
    nonce: Buffer.from(fields.nonce),
    terms: Buffer.from(extractRawTermsBytes(payload)),
    ref: paymentRef(digest).replace('-', ''),
  };
}

/** A final transfer of 100 to the payment's deposit. */
export function arrivalAt(
  { digest, network, depositBytes, asset }: PaymentEntity,
  change: Partial<TransferEntity> = {},
): Partial<TransferEntity> {
  return {
    network,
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

export function operatorTxOf(
  { network, digest }: PaymentEntity,
  change: Partial<OperatorTxEntity> = {},
) {
  return {
    network,
    signerAddress: `0x${'0f'.repeat(20)}`,
    purpose: 'sweep',
    rawTx: Buffer.of(1),
    txHash: `0x${randomBytes(32).toString('hex')}`,
    feeCap: '0',
    status: 'signed',
    digests: [digest],
    ...change,
  };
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
