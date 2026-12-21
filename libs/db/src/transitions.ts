import { encodeId } from '@zkpay/core';
import {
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
  const confirmedSweeps = allTransfers.filter(
    (t) => t.direction === 'sweep' && t.status === 'confirmed',
  );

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
 * Runs the pure state machine under `SELECT ... FOR UPDATE` on `payments`, updates status columns
 * and `state_version`, writes every emitted event with `ON CONFLICT (dedupe_key) DO NOTHING`, and
 * executes `NOTIFY zkpay_events` inside the caller's transaction (`API-03`).
 */
export async function applyTransition(
  manager: EntityManager,
  digest: Buffer,
  _change: TransitionFactChange,
): Promise<StateOutput> {
  const payment = await manager
    .getRepository(PaymentEntity)
    .createQueryBuilder('p')
    .setLock('pessimistic_write')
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
  const confirmedSweepRows = allTransfers.filter(
    (t) => t.direction === 'sweep' && t.status === 'confirmed',
  );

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

  const now = new Date();
  const totalsChanged =
    payment.receivedConfirmed !== output.receivedConfirmed.toString(10) ||
    payment.receivedPending !== output.receivedPending.toString(10);

  if (output.changed || totalsChanged) {
    payment.status = output.status;
    payment.amountStatus = output.amountStatus;
    payment.settlementStatus = output.settlementStatus;
    payment.exceptions = [...output.exceptions];
    payment.receivedConfirmed = output.receivedConfirmed.toString(10);
    payment.receivedPending = output.receivedPending.toString(10);
    payment.stateVersion = output.nextStateVersion;
    payment.updatedAt = now;

    if (payment.firstSeenAt === null && output.amountStatus !== 'waiting') {
      payment.firstSeenAt = now;
    }
    if (payment.paidAt === null && PAID_STATUSES.has(output.amountStatus)) {
      payment.paidAt = now;
    }
    if (output.changed) {
      payment.statusChangedAt = now;
    }

    await manager.getRepository(PaymentEntity).save(payment);
  }

  if (output.events.length === 0) {
    return output;
  }

  const projection = buildPayerProjectionFromEntities(payment, allTransfers, payment.orderHandle);

  const transferByKey = new Map<string, PayerTransferProjection>();
  for (const pt of projection.transfers) {
    transferByKey.set(formatFactKey(pt.network, pt.tx_hash, pt.source), pt);
  }

  const settlementByKey = new Map<string, PayerSettlementProjection>();
  for (const s of confirmedSweepRows) {
    const key = formatFactKey(s.network, s.txHash, s.source);
    const matchingProj = projection.settlements.find(
      (ps) =>
        ps.network === s.network &&
        ps.tx_hash === canonicalTxHashForNetwork(s.network, s.txHash) &&
        ps.asset.toLowerCase() === s.asset.toLowerCase() &&
        ps.merchant_amount === s.amount &&
        ps.fee_amount === s.feeAmount,
    );
    if (matchingProj !== undefined) {
      settlementByKey.set(key, matchingProj);
    }
  }

  let insertedAny = false;
  for (const ev of output.events) {
    const triggerTransfer =
      ev.triggerTransferKey !== undefined ? transferByKey.get(ev.triggerTransferKey) : undefined;
    const triggerSettlement =
      ev.triggerSettlementKey !== undefined
        ? settlementByKey.get(ev.triggerSettlementKey)
        : undefined;

    const eventData = buildPaymentEventData(projection, payment.stateVersion, {
      ...(triggerTransfer !== undefined ? { transfer: triggerTransfer } : {}),
      ...(triggerSettlement !== undefined ? { settlement: triggerSettlement } : {}),
    });

    const eventId = generateEventId();
    const inserted: Array<{ seq: string }> = await manager.query(
      `
      INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
      VALUES ($1, $2, $3, $4, $5::jsonb, $6)
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING seq::text AS seq
      `,
      [
        eventId,
        ev.type,
        payment.digest,
        payment.merchantId,
        JSON.stringify(eventData),
        ev.dedupeKey,
      ],
    );
    if (inserted.length > 0) {
      insertedAny = true;
    }
  }

  if (!insertedAny && output.changed) {
    const fallbackData = buildPaymentEventData(projection, payment.stateVersion);
    const fallbackId = generateEventId();
    const fallbackDedupe = `payment.state_changed:${payment.digest.toString('hex')}:${String(payment.stateVersion)}`;
    const inserted: Array<{ seq: string }> = await manager.query(
      `
      INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
      VALUES ($1, 'payment.state_changed', $2, $3, $4::jsonb, $5)
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING seq::text AS seq
      `,
      [fallbackId, payment.digest, payment.merchantId, JSON.stringify(fallbackData), fallbackDedupe],
    );
    if (inserted.length > 0) {
      insertedAny = true;
    }
  }

  if (insertedAny) {
    await manager.query(`NOTIFY zkpay_events`);
  }

  return output;
}
