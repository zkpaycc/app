import { encodeId, toCaip10 } from '@zkpay/core';
import { SUI_NETWORK_REF_MAP } from '@zkpay/registry';
import {
  buildPaymentEventData,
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
  OrderPaymentEntity,
  PaymentEntity,
  ProcessHeartbeatEntity,
  SettlementEntity,
  SweepJobEntity,
  TransferEntity,
} from './entities/index.js';

export type TransitionFactChange =
  | { readonly kind: 'transfer'; readonly network: string; readonly txHash: string; readonly source: string }
  | { readonly kind: 'settlement'; readonly network: string; readonly txHash: string; readonly source: string }
  | { readonly kind: 'sweep'; readonly sweepJobId: string };

const PAID_STATUSES = new Set(['paid', 'paid_within_tolerance', 'overpaid', 'paid_late']);

/**
 * Builds the canonical payer projection (`GET /v2/payments/{key}`, SSE, and webhook `data.payment`)
 * from persisted TypeORM rows.
 */
export function buildPayerProjectionFromEntities(
  payment: PaymentEntity,
  transfers: readonly TransferEntity[],
  settlements: readonly SettlementEntity[],
  orderHandle: string | null,
): PayerPaymentProjection {
  const idText = encodeId(payment.idBytes);
  const anchorDisplay = formatFamilyRawBytes(payment.family, payment.anchor);
  const anchorCaip10 =
    toCaip10(payment.family, payment.networkRef, anchorDisplay, SUI_NETWORK_REF_MAP) ??
    `${payment.network}:${anchorDisplay}`;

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
    transfers.map((t) => ({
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
    settlements.map((s) => ({
      network: s.network,
      txHash: s.txHash,
      source: s.source,
      asset: s.asset,
      merchantAmount: BigInt(s.merchantAmount),
      feeAmount: BigInt(s.feeAmount),
      kind: s.kind,
      sweptBy: s.sweptBy,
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

  const transfers = await manager
    .getRepository(TransferEntity)
    .createQueryBuilder('t')
    .where('t.digest = :digest', { digest })
    .getMany();
  const settlements = await manager
    .getRepository(SettlementEntity)
    .createQueryBuilder('s')
    .where('s.digest = :digest', { digest })
    .getMany();
  const orderLink = await manager
    .getRepository(OrderPaymentEntity)
    .createQueryBuilder('op')
    .where('op.digest = :digest', { digest })
    .getOne();
  const sweepsInFlight = await manager
    .getRepository(SweepJobEntity)
    .createQueryBuilder('sj')
    .where('sj.network = :network', { network: payment.network })
    .andWhere('sj.deposit_bytes = :dep', { dep: payment.depositBytes })
    .andWhere(`sj.state IN ('building', 'signing', 'broadcast', 'included')`)
    .getCount();

  const stateTransfers: StateTransferRow[] = transfers.map((t) => ({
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

  const stateSettlements: StateSettlementRow[] = settlements.map((s) => ({
    network: s.network,
    txHash: s.txHash,
    source: s.source,
    asset: s.asset,
    kind: s.kind as StateSettlementRow['kind'],
    merchantAmount: BigInt(s.merchantAmount),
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

  const projection = buildPayerProjectionFromEntities(
    payment,
    transfers,
    settlements,
    orderLink?.handle ?? null,
  );

  const transferByKey = new Map<string, PayerTransferProjection>();
  for (const pt of projection.transfers) {
    transferByKey.set(formatFactKey(pt.network, pt.tx_hash, pt.source), pt);
  }

  const settlementByKey = new Map<string, PayerSettlementProjection>();
  for (const s of settlements) {
    const key = formatFactKey(s.network, s.txHash, s.source);
    const matchingProj = projection.settlements.find(
      (ps) =>
        ps.network === s.network &&
        ps.tx_hash === (s.network.startsWith('eip155:') ? s.txHash.toLowerCase() : s.txHash) &&
        ps.asset.toLowerCase() === s.asset.toLowerCase() &&
        ps.merchant_amount === s.merchantAmount &&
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
    // Safety net (e.g. reorg drop -> re-seen where payment.seen already existed): ensure SSE fires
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

/**
 * Upserts a worker heartbeat row (`API-01` for `monitor`, `sweeper`, `relay`).
 */
export async function upsertProcessHeartbeat(
  manager: EntityManager,
  input: {
    readonly role: 'monitor' | 'sweeper' | 'relay';
    readonly instanceId: string;
    readonly imageDigest: string;
    readonly ready: boolean;
  },
): Promise<void> {
  await manager
    .getRepository(ProcessHeartbeatEntity)
    .createQueryBuilder()
    .insert()
    .into(ProcessHeartbeatEntity)
    .values({
      role: input.role,
      instanceId: input.instanceId,
      imageDigest: input.imageDigest,
      ready: input.ready,
      at: new Date(),
    })
    .orUpdate(['image_digest', 'ready', 'at'], ['role', 'instance_id'])
    .execute();
}
