import { randomBytes } from 'node:crypto';
import { PaymentEntity } from '@app/db';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import type { DataSource } from 'typeorm';
import { BlockStore, type MatchedBlock } from '@app/monitor';
import { NETWORK, paymentOf } from '../payments.js';
import { AMOUNT, BIGGEST_MERCHANT, FEE } from './history.js';

let height = BigInt(Math.floor(Date.now() / 1_000));

export function times(iterations: number) {
  return { iterations, time: 0, warmupIterations: 1, warmupTime: 0 };
}

export function registerPayments(dataSource: DataSource, count: number): Promise<PaymentEntity[]> {
  const payments = Array.from({ length: count }, () =>
    dataSource.manager.create(PaymentEntity, {
      ...paymentOf({ amount: AMOUNT.toString(10), sweepThreshold: '1000000' }),
      merchantId: BIGGEST_MERCHANT,
    }),
  );
  return dataSource.manager.save(payments, { chunk: 500 });
}

export function blockThatPays(payments: readonly PaymentEntity[]): MatchedBlock {
  return {
    ...emptyBlock(),
    candidates: payments.map((payment) => ({
      txHash: randomHash(),
      source: 'log:0',
      payment: watched(payment),
      asset: payment.asset,
      amount: AMOUNT,
    })),
  };
}

export function blockThatSweeps(payments: readonly PaymentEntity[]): MatchedBlock {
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
    })),
  };
}

export async function saveAndConfirm(dataSource: DataSource, block: MatchedBlock): Promise<void> {
  const store = new BlockStore({
    network: NETWORK,
    dataSource,
    registry: createRegistryClient(getSnapshot()),
  });
  await store.save(block, new Date());
  await store.settle(block.header, 'confirmed', await store.pendingMoves(block.header));
}

function emptyBlock(): MatchedBlock {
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

export function randomHash(): string {
  return `0x${randomBytes(32).toString('hex')}`;
}
