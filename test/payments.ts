import { randomBytes } from 'node:crypto';
import {
  PaymentEntity,
  TransferEntity,
  applyTransitions,
  createAppDataSource,
  idColumnsOf,
  type OperatorTxEntity,
} from '@app/db';
import { familyFromNetwork } from '@app/domain';
import { decodeId, decodePayload, encodePayload, randomNonce } from '@zkpay/core';
import { createRegistryClient, getSnapshot, type Asset, type Snapshot } from '@zkpay/registry';
import { mintId } from '@zkpay/sdk/mint';
import type { DataSource } from 'typeorm';
import { GOLDEN_PAYMENT_ROW, NETWORK, USDC } from './golden-payment.js';

export { NETWORK, USDC };
export const ETH = `${NETWORK}/slip44:60`;
const { fields: SAMPLE_FIELDS } = decodePayload(GOLDEN_PAYMENT_ROW.idBytes);

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';

export async function openEmptyDatabase(url = DATABASE_URL): Promise<DataSource> {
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
  const payload = encodePayload({ ...SAMPLE_FIELDS, nonce: randomNonce() });
  const depositBytes = randomBytes(20);
  const depositAddress = `0x${depositBytes.toString('hex')}`;
  return {
    ...idColumnsOf(decodePayload(payload)),
    family: GOLDEN_PAYMENT_ROW.family,
    network: NETWORK,
    destinationCaip10: GOLDEN_PAYMENT_ROW.destinationCaip10,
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
    ...idColumnsOf(decodeId(id)),
    family: familyFromNetwork(network),
    network,
    destinationCaip10: `${network}:${destination}`,
    asset,
    kind: 'reusable',
    livemode: createRegistryClient(snapshot).getNetwork(network)?.testnet === false,
    depositBytes: Buffer.from(deposit.raw),
    depositAddress: deposit.address,
    watchAddress: deposit.address,
  };
}

/** A final transfer of 100 to the payment's deposit. */
export function arrivalAt(
  { digest, merchantId, livemode, network, depositBytes, asset }: PaymentEntity,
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
    merchantId,
    livemode,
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

/** A final sweep whose destination refused the 100. */
export function refusalOf(
  payment: PaymentEntity,
  change: Partial<TransferEntity> = {},
): Partial<TransferEntity> {
  return sweepOf(payment, { match: 'deferred', amount: '100', feeAmount: '0', ...change });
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
