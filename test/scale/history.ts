import { randomBytes } from 'node:crypto';
import {
  DestinationEntity,
  MerchantActionEntity,
  MerchantEntity,
  OperatorTxEntity,
  PaymentEntity,
  TransferEntity,
  WebhookEndpointEntity,
  applyTransitions,
} from '@app/db';
import { mapConcurrently } from '@app/domain';
import type { DataSource, EntityManager } from 'typeorm';
import { USDC, arrivalAt, operatorTxOf, paymentOf, sweepOf } from '../payments.js';
import { attemptOf } from '../webhooks.js';

const YEAR_MS = 365 * 24 * 60 * 60 * 1_000;
const MERCHANTS = 500;
const PAYMENTS_PER_TRANSACTION = 500;
const WRITERS = 4;
const SWEEPS_PER_TRANSACTION = 10;
const PAYMENTS_PER_DONATION = 20;
const EVENTS_PER_STATEMENT = 50_000;
const UNLISTED_TOKEN = USDC.replace(/0x.*/, `0x${'77'.repeat(20)}`);

export const BIGGEST_MERCHANT = merchantIdOf(0);
export const DONATIONS = 'DONATIONS';
export const AMOUNT = 25_000_000n;
export const FEE = AMOUNT / 200n;

type Story = 'forwarded' | 'tooSmall' | 'unlisted' | 'waiting';

export async function writeHistory(dataSource: DataSource, count: number): Promise<void> {
  await writeMerchants(dataSource);
  await dataSource.query('ALTER TABLE events ALTER fanned_out_at SET DEFAULT now()');
  await mapConcurrently(startsOf(count, PAYMENTS_PER_TRANSACTION), WRITERS, (start) =>
    dataSource.transaction((manager) => writePayments(manager, start, count)),
  );
  await writeDonations(dataSource, Math.ceil(count / PAYMENTS_PER_DONATION));
  await dataSource.query('ALTER TABLE events ALTER fanned_out_at DROP DEFAULT');
  await writeDeliveries(dataSource);
  await dataSource.query('VACUUM ANALYZE');
}

async function writeMerchants(dataSource: DataSource): Promise<void> {
  const ids = Array.from({ length: MERCHANTS }, (_, index) => merchantIdOf(index));
  await dataSource
    .getRepository(MerchantEntity)
    .insert(ids.map((id, i) => ({ id, displayName: `Merchant ${String(i)}` })));
  await dataSource
    .getRepository(WebhookEndpointEntity)
    .insert(ids.map((merchantId) => ({ merchantId, url: 'https://example.com/webhooks' })));
  const actions = await dataSource.getRepository(MerchantActionEntity).save(
    ids.map((merchantId) => ({
      merchantId,
      account: `eip155:1:0x${'11'.repeat(20)}`,
      action: 'destination.set',
      params: {},
      origin: 'https://dashboard.example.com',
      signedText: 'seed',
      signature: '0x',
    })),
  );
  const { network, livemode, destination, destinationCaip10: caip10 } = paymentOf();
  await dataSource.getRepository(DestinationEntity).insert(
    ids.map((merchantId, i) => ({
      merchantId,
      network,
      livemode,
      destination,
      caip10,
      status: 'active',
      activatedActionId: actions[i]?.id ?? '',
    })),
  );
}

async function writePayments(manager: EntityManager, start: number, count: number): Promise<void> {
  const payments = Array.from({ length: PAYMENTS_PER_TRANSACTION }, (_, index) => {
    const n = start + index;
    return manager.create(PaymentEntity, {
      ...paymentOf({ amount: AMOUNT.toString(10), sweepThreshold: '1000000' }),
      merchantId: merchantIdOf(n % 2 === 0 ? 0 : n % MERCHANTS),
      referenceId: `ORD-${String(n)}`,
      createdAt: new Date(Date.now() - YEAR_MS * (1 - n / count)),
    });
  });
  await manager.insert(PaymentEntity, payments);

  const stories = Object.groupBy(payments, (_, index) => storyOf(start + index));
  const { forwarded = [], tooSmall = [], unlisted = [] } = stories;
  await record(manager, [
    ...forwarded.map((payment) => arrivalOf(payment)),
    ...tooSmall.map((payment) => arrivalOf(payment, { amount: '500' })),
    ...unlisted.map((payment) =>
      arrivalOf(payment, { asset: UNLISTED_TOKEN, match: 'wrong_asset' }),
    ),
  ]);
  await sweep(manager, forwarded);
}

async function writeDonations(dataSource: DataSource, count: number): Promise<void> {
  const payment = dataSource.manager.create(PaymentEntity, {
    ...paymentOf({ amount: null, kind: 'per_customer', sweepThreshold: '1000000' }),
    merchantId: BIGGEST_MERCHANT,
    referenceId: DONATIONS,
    createdAt: new Date(Date.now() - YEAR_MS),
  });
  await dataSource.manager.insert(PaymentEntity, payment);
  const minutesBetween = YEAR_MS / 60_000 / count;
  for (let written = 0; written < count; written += PAYMENTS_PER_TRANSACTION) {
    const arrivals = Array.from(
      { length: Math.min(PAYMENTS_PER_TRANSACTION, count - written) },
      (_, index) => arrivalOf(payment, minutesAfter(payment, (written + index) * minutesBetween)),
    );
    const donations = BigInt(arrivals.length);
    await dataSource.transaction(async (manager) => {
      await record(manager, arrivals);
      await record(manager, [
        sweepOf(payment, {
          amount: (donations * (AMOUNT - FEE)).toString(10),
          feeAmount: (donations * FEE).toString(10),
          ...minutesAfter(payment, (written + arrivals.length) * minutesBetween),
        }),
      ]);
    });
  }
}

async function sweep(manager: EntityManager, payments: readonly PaymentEntity[]): Promise<void> {
  const batches = Object.values(
    Object.groupBy(payments, (_, index) => Math.floor(index / SWEEPS_PER_TRANSACTION)),
  );
  const swept = batches.flatMap((batch = []) => {
    const last = batch.at(-1);
    return last === undefined
      ? []
      : [{ batch, transaction: operatorTxOf(last), block: minutesAfter(last, 2) }];
  });
  await manager.insert(
    OperatorTxEntity,
    swept.map(({ batch, transaction }) => ({
      ...transaction,
      rawTx: randomBytes(200 * batch.length),
      status: 'included',
      digests: batch.map(({ digest }) => digest),
    })),
  );
  await record(
    manager,
    swept.flatMap(({ batch, transaction: { txHash }, block }) =>
      batch.map((payment, index) =>
        sweepOf(payment, {
          txHash,
          source: `log:${String(index)}`,
          amount: (AMOUNT - FEE).toString(10),
          feeAmount: FEE.toString(10),
          ...block,
        }),
      ),
    ),
  );
}

function arrivalOf(
  payment: PaymentEntity,
  change: Partial<TransferEntity> = {},
): Partial<TransferEntity> {
  return arrivalAt(payment, {
    fromAddress: `0x${randomBytes(20).toString('hex')}`,
    amount: AMOUNT.toString(10),
    ...minutesAfter(payment, 1),
    ...change,
  });
}

function minutesAfter({ createdAt }: PaymentEntity, minutes: number) {
  const blockTime = new Date(createdAt.getTime() + minutes * 60_000);
  return {
    blockTime,
    blockNumber: String(Math.floor(blockTime.getTime() / 2_000)),
    detectedAt: blockTime,
    confirmedAt: blockTime,
  };
}

async function record(
  manager: EntityManager,
  transfers: readonly Partial<TransferEntity>[],
): Promise<void> {
  const entities = transfers.map((transfer) => manager.create(TransferEntity, transfer));
  await manager.insert(TransferEntity, entities);
  await applyTransitions(
    manager,
    entities.flatMap(({ digest }) => digest ?? []),
    entities,
  );
}

async function writeDeliveries(dataSource: DataSource): Promise<void> {
  const [{ newest }] = await dataSource.query<[{ readonly newest: string }]>(
    'SELECT max(seq) AS newest FROM events',
  );
  await mapConcurrently(startsOf(Number(newest), EVENTS_PER_STATEMENT), WRITERS, (start) =>
    dataSource.query(
      `INSERT INTO webhook_deliveries
         (event_seq, endpoint_id, type, livemode, receiver, status, attempts, attempt_log,
          next_attempt_at, gives_up_at)
       SELECT e.seq, w.id, e.type, e.livemode, w.id::text, 'delivered', 1, $3::jsonb, NULL,
              e.created_at + interval '72 hours'
       FROM events e JOIN webhook_endpoints w USING (merchant_id)
       WHERE e.type <> 'payment.state_changed' AND e.seq > $1 AND e.seq <= $2`,
      [start, start + EVENTS_PER_STATEMENT, JSON.stringify([attemptOf({ statusCode: 200 })])],
    ),
  );
}

function startsOf(count: number, step: number): number[] {
  return Array.from({ length: Math.ceil(count / step) }, (_, index) => index * step);
}

function storyOf(n: number): Story {
  const share = n % 100;
  if (share < 70) return 'forwarded';
  if (share === 70) return 'tooSmall';
  return share === 71 ? 'unlisted' : 'waiting';
}

function merchantIdOf(index: number): string {
  return `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
}
