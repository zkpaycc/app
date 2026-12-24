import { encodeId } from '@zkpay/core';
import {
  INTERNAL_STATE_CHANGED_EVENT,
  buildPaymentEventData,
  canonicalTxHashForNetwork,
  computeState,
  formatFactKey,
  formatFamilyRawBytes,
  generateEventId,
  serializePayerProjection,
  type PayerPaymentProjection,
  type PayerSettlementProjection,
  type PayerTransferProjection,
  type StateEventSpec,
  type StateOutput,
  type StateSettlementRow,
  type StateTransferRow,
} from '@app/domain';
import type { EntityManager } from 'typeorm';
import {
  OperatorTxEntity,
  PaymentEntity,
  TransferEntity,
} from './entities/index.js';

export type TransitionFactChange =
  | { readonly kind: 'transfer'; readonly network: string; readonly txHash: string; readonly source: string }
  | { readonly kind: 'settlement'; readonly network: string; readonly txHash: string; readonly source: string }
  | { readonly kind: 'sweep'; readonly operatorTxId: string };

const PAID_STATUSES = new Set(['paid', 'paid_within_tolerance', 'overpaid', 'paid_late']);

/**
 * Builds the canonical payer projection (`GET /v2/payments/{key}`, realtime push, and webhook `data.payment`)
 * from a payment row and its unified `transfers` rows (incoming `'in'` + confirmed `'sweep'`).
 */
export function buildPayerProjectionFromEntities(
  payment: PaymentEntity,
  allTransfers: readonly TransferEntity[],
  orderHandle: string | null = payment.orderHandle,
): PayerPaymentProjection {
  const idText = encodeId(payment.idBytes);
  const anchorDisplay = formatFamilyRawBytes(payment.family, payment.anchor);
  const anchorCaip10 = `${payment.network}:${anchorDisplay}`;

  const incoming = allTransfers.filter((t) => t.direction === 'in');
  const confirmedSweeps = allTransfers.filter(isConfirmedSweep);

  return serializePayerProjection(
    {
      idText,
      digestHex: payment.digest.toString('hex'),
      ref: payment.ref,
      scheme: `${payment.family}/${String(payment.scheme)}`,
      network: payment.network,
      anchorCaip10,
      destinationCaip10: payment.destinationCaip10,
      depositAddress: payment.depositAddress,
      asset: payment.asset,
      amount: payment.amount !== null ? BigInt(payment.amount) : null,
      quoteExpiry: payment.quoteExpiry,
      kind: payment.kind,
      livemode: payment.livemode,
      status: payment.status,
      amountStatus: payment.amountStatus,
      settlementStatus: payment.settlementStatus,
      destinationRetiredAt: payment.destinationRetiredAt,
      toleranceBps: payment.toleranceBps,
      receivedConfirmed: BigInt(payment.receivedConfirmed),
      receivedPending: BigInt(payment.receivedPending),
      exceptions: payment.exceptions,
      metadata: payment.metadata,
      redirectUrl: payment.redirectUrl,
      orderHandle,
      createdAt: payment.createdAt,
    },
    incoming.map((t) => ({
      network: t.network,
      txHash: t.txHash,
      source: t.source,
      asset: t.asset,
      amount: BigInt(t.amount),
      fromAddress: t.fromAddress,
      status: t.status,
      confirmations: t.confirmations,
      confirmationsRequired: t.confirmationsRequired,
      blockNumber: BigInt(t.blockNumber),
      blockTime: t.blockTime,
      role: t.role,
      match: t.match,
    })),
    confirmedSweeps.map((s) => ({
      network: s.network,
      txHash: s.txHash,
      source: s.source,
      asset: s.asset,
      merchantAmount: BigInt(s.amount),
      feeAmount: BigInt(s.feeAmount),
      kind: s.match ?? 'swept',
      sweptBy: s.fromAddress,
      blockTime: s.blockTime,
    })),
  );
}

/**
 * Runs the pure state machine under `SELECT ... FOR NO KEY UPDATE` on `payments`, which lets
 * others insert rows that point at the payment and so cannot deadlock with them. Updates status columns
 * and `state_version`, writes every emitted event with `ON CONFLICT (dedupe_key) DO NOTHING`, and
 * executes `NOTIFY zkpay_events` inside the caller's transaction (`API-03`).
 */
export async function applyTransition(
  manager: EntityManager,
  digest: Buffer,
  _change?: TransitionFactChange,
): Promise<StateOutput> {
  const payment = await manager
    .getRepository(PaymentEntity)
    .createQueryBuilder('p')
    .setLock('for_no_key_update')
    .where('p.digest = :digest', { digest })
    .getOne();

  if (payment === null) {
    throw new Error(`applyTransition: payment ${digest.toString('hex')} not found`);
  }

  const allTransfers = await manager
    .getRepository(TransferEntity)
    .createQueryBuilder('t')
    .where('t.digest = :digest', { digest })
    .getMany();

  const sweepsInFlight = await manager
    .getRepository(OperatorTxEntity)
    .createQueryBuilder('ot')
    .where('ot.network = :network', { network: payment.network })
    .andWhere(`ot.purpose = 'sweep'`)
    .andWhere(`ot.status IN ('signed', 'broadcast')`)
    .andWhere(':digest = ANY(ot.digests)', { digest })
    .getCount();

  const incomingRows = allTransfers.filter((t) => t.direction === 'in');
  const confirmedSweepRows = allTransfers.filter(isConfirmedSweep);

  const stateTransfers: StateTransferRow[] = incomingRows.map((t) => ({
    network: t.network,
    txHash: t.txHash,
    source: t.source,
    asset: t.asset,
    amount: BigInt(t.amount),
    status: t.status as StateTransferRow['status'],
    role: t.role as StateTransferRow['role'],
    match: (t.match ?? 'unknown_asset') as StateTransferRow['match'],
    blockNumber: BigInt(t.blockNumber),
    blockTime: t.blockTime,
  }));

  const stateSettlements: StateSettlementRow[] = confirmedSweepRows.map((s) => ({
    network: s.network,
    txHash: s.txHash,
    source: s.source,
    asset: s.asset,
    kind: (s.match ?? 'swept') as StateSettlementRow['kind'],
    merchantAmount: BigInt(s.amount),
    feeAmount: BigInt(s.feeAmount),
    blockNumber: BigInt(s.blockNumber),
  }));

  const output = computeState(
    {
      payment: {
        digestHex: payment.digest.toString('hex'),
        network: payment.network,
        kind: payment.kind,
        asset: payment.asset,
        amount: payment.amount !== null ? BigInt(payment.amount) : null,
        quoteExpiry: payment.quoteExpiry,
        toleranceBps: payment.toleranceBps,
        sweepThreshold: BigInt(payment.sweepThreshold),
      },
      transfers: stateTransfers,
      settlements: stateSettlements,
      sweepsInFlight,
    },
    {
      status: payment.status,
      amountStatus: payment.amountStatus,
      settlementStatus: payment.settlementStatus,
      exceptions: payment.exceptions,
      stateVersion: payment.stateVersion,
    },
  );

  await savePaymentState(manager, payment, output);

  let inserted = await insertEvents(manager, payment, allTransfers, output.events);
  if (inserted === 0 && output.changed && output.events.length > 0) {
    inserted = await insertEvents(manager, payment, allTransfers, [
      {
        type: INTERNAL_STATE_CHANGED_EVENT,
        dedupeKey: `${INTERNAL_STATE_CHANGED_EVENT}:${digest.toString('hex')}:${String(payment.stateVersion)}`,
      },
    ]);
  }
  if (inserted > 0) await manager.query(`NOTIFY zkpay_events`);

  return output;
}

async function savePaymentState(
  manager: EntityManager,
  payment: PaymentEntity,
  output: StateOutput,
): Promise<void> {
  const receivedConfirmed = output.receivedConfirmed.toString(10);
  const receivedPending = output.receivedPending.toString(10);
  const totalsChanged =
    payment.receivedConfirmed !== receivedConfirmed || payment.receivedPending !== receivedPending;
  if (!output.changed && !totalsChanged) return;

  const now = new Date();
  payment.status = output.status;
  payment.amountStatus = output.amountStatus;
  payment.settlementStatus = output.settlementStatus;
  payment.exceptions = [...output.exceptions];
  payment.receivedConfirmed = receivedConfirmed;
  payment.receivedPending = receivedPending;
  payment.stateVersion = output.nextStateVersion;
  payment.updatedAt = now;
  if (output.amountStatus !== 'waiting') payment.firstSeenAt ??= now;
  if (PAID_STATUSES.has(output.amountStatus)) payment.paidAt ??= now;
  if (output.changed) payment.statusChangedAt = now;

  await manager.getRepository(PaymentEntity).save(payment);
}

/**
 * Stores the events not stored before and returns how many that was. The state machine names every
 * event of the payment's whole history each time, so the known ones are dropped in one query.
 */
async function insertEvents(
  manager: EntityManager,
  payment: PaymentEntity,
  allTransfers: readonly TransferEntity[],
  events: readonly StateEventSpec[],
): Promise<number> {
  if (events.length === 0) return 0;

  const stored: Array<{ dedupe_key: string }> = await manager.query(
    `SELECT dedupe_key FROM events WHERE dedupe_key = ANY($1::text[])`,
    [events.map(({ dedupeKey }) => dedupeKey)],
  );
  const known = new Set(stored.map(({ dedupe_key }) => dedupe_key));
  const fresh = events.filter(({ dedupeKey }) => !known.has(dedupeKey));
  if (fresh.length === 0) return 0;

  const projection = buildPayerProjectionFromEntities(payment, allTransfers);
  const transfers = indexTransfers(projection);
  const settlements = indexSettlements(projection, allTransfers);
  const data = fresh.map(({ triggerTransferKey = '', triggerSettlementKey = '' }) => {
    const transfer = transfers.get(triggerTransferKey);
    const settlement = settlements.get(triggerSettlementKey);
    return JSON.stringify(
      buildPaymentEventData(projection, payment.stateVersion, {
        ...(transfer !== undefined ? { transfer } : {}),
        ...(settlement !== undefined ? { settlement } : {}),
      }),
    );
  });

  const inserted: unknown[] = await manager.query(
    `
    INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
    SELECT e.id, e.type, $1, $2, e.data, e.dedupe_key
    FROM unnest($3::text[], $4::text[], $5::jsonb[], $6::text[])
      WITH ORDINALITY AS e (id, type, data, dedupe_key, position)
    ORDER BY e.position
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING seq
    `,
    [
      payment.digest,
      payment.merchantId,
      fresh.map(() => generateEventId()),
      fresh.map(({ type }) => type),
      data,
      fresh.map(({ dedupeKey }) => dedupeKey),
    ],
  );
  return inserted.length;
}

function isConfirmedSweep({ direction, status }: TransferEntity): boolean {
  return direction === 'sweep' && status === 'confirmed';
}

function indexTransfers(projection: PayerPaymentProjection): Map<string, PayerTransferProjection> {
  return new Map(
    projection.transfers.map((t) => [formatFactKey(t.network, t.tx_hash, t.source), t]),
  );
}

/** A projected settlement has no source, so it is paired with its sweep by its other fields. */
function indexSettlements(
  projection: PayerPaymentProjection,
  allTransfers: readonly TransferEntity[],
): Map<string, PayerSettlementProjection> {
  const byContent = new Map(
    projection.settlements.map((s) => [
      JSON.stringify([s.network, s.tx_hash, s.asset.toLowerCase(), s.merchant_amount, s.fee_amount]),
      s,
    ]),
  );
  const byFactKey = new Map<string, PayerSettlementProjection>();
  for (const sweep of allTransfers.filter(isConfirmedSweep)) {
    const { network, txHash, source, asset, amount, feeAmount } = sweep;
    const canonicalHash = canonicalTxHashForNetwork(network, txHash);
    const settlement = byContent.get(
      JSON.stringify([network, canonicalHash, asset.toLowerCase(), amount, feeAmount]),
    );
    if (settlement !== undefined) {
      byFactKey.set(formatFactKey(network, txHash, source), settlement);
    }
  }
  return byFactKey;
}
