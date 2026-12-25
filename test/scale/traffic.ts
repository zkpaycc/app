import { randomBytes } from 'node:crypto';
import { PaymentEntity } from '@app/db';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import type { DataSource } from 'typeorm';
import { BlockStore } from '../../apps/monitor/src/block-store.js';
import type { ScannedBlock } from '../../apps/monitor/src/families/adapter.js';
import { NETWORK, paymentOf } from '../payments.js';
import { BIGGEST_MERCHANT } from './history.js';

const AMOUNT = 25_000_000n;
const FEE = 125_000n;

export function times(iterations: number) {
  return { iterations, time: 0, warmupIterations: 1, warmupTime: 0 };
}

let height = BigInt(Math.floor(Date.now() / 1_000));

export function registerPayments(dataSource: DataSource, count: number): Promise<PaymentEntity[]> {
  const payments = Array.from({ length: count }, () =>
    dataSource.manager.create(PaymentEntity, {
      ...paymentOf({ amount: AMOUNT.toString(), sweepThreshold: '1000000' }),
      merchantId: BIGGEST_MERCHANT,
    }),
  );
  return dataSource.manager.save(payments, { chunk: 500 });
}

export function blockThatPays(payments: readonly PaymentEntity[]): ScannedBlock {
  return {
    ...emptyBlock(),
    candidates: payments.map((payment) => ({
      txHash: randomHash(),
      source: 'log:0',
      payment: watched(payment),
      asset: payment.asset,
      amount: AMOUNT,
      internal: false,
      method: 'log',
    })),
  };
}

export function blockThatSweeps(payments: readonly PaymentEntity[]): ScannedBlock {
  const txHash = randomHash();
  return {
    ...emptyBlock(),
    sweepFacts: payments.map((payment, index) => ({
      txHash,
      source: `log:${String(index)}`,
      payment: watched(payment),
      asset: payment.asset,
      kind: 'swept',
      merchantAmount: AMOUNT - FEE,
      feeAmount: FEE,
      feeTo: 'treasury',
    })),
  };
}

export async function saveAndConfirm(dataSource: DataSource, block: ScannedBlock): Promise<void> {
  const store = new BlockStore({
    network: NETWORK,
    dataSource,
    registry: createRegistryClient(getSnapshot()),
  });
  await store.save(block);
  await store.confirm(block.header);
}

function emptyBlock(): ScannedBlock {
  height += 1n;
  return {
    header: {
      number: height,
      hash: randomHash(),
      parentHash: randomHash(),
      parentNumber: height - 1n,
      time: new Date(),
    },
    candidates: [],
    sweepFacts: [],
  };
}

function watched({ digest, network, asset, watchAddress, depositBytes }: PaymentEntity) {
  return { digest, network, asset, address: watchAddress, addressBytes: depositBytes };
}

function randomHash(): string {
  return `0x${randomBytes(32).toString('hex')}`;
}
