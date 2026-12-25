import {
  INTERNAL_STATE_CHANGED_EVENT,
  addTransfer,
  computeState,
  generateEventId,
  listTransferEvents,
  projectSettlement,
  projectTransfer,
  type PaymentEventData,
  type PaymentTerms,
  type Received,
  type TransferEvent,
} from '@app/domain';
import type { EntityManager } from 'typeorm';
import { PaymentEntity, type TransferEntity } from './entities/index.js';
import { viewPayments, type ViewedPayment } from './payment-views.js';
import { toByteaText } from './query-utils.js';
import { FAILED_AFTER_TRIES, updateUnsweptBalances } from './unswept-balances.js';

interface PaymentEvent extends TransferEvent {
  readonly cause: Omit<PaymentEventData, 'payment'>;
}

interface MovedPayment {
  readonly payment: PaymentEntity;
  readonly events: readonly PaymentEvent[];
}

interface UnconfirmedRow {
  readonly digest: Buffer;
  readonly pending: string;
  readonly has_sweep: boolean;
}

interface BalancesRow {
  readonly digest: Buffer;
  readonly is_unswept: boolean;
  readonly is_refused: boolean;
  readonly is_being_swept: boolean;
  readonly has_forward_failed: boolean;
}

type Facts = Omit<UnconfirmedRow & BalancesRow, 'digest'>;

const NO_FACTS: Facts = {
  pending: '0',
  has_sweep: false,
  is_unswept: false,
  is_refused: false,
  is_being_swept: false,
  has_forward_failed: false,
};

const PAID_STATUSES = new Set(['paid', 'paid_within_tolerance', 'overpaid', 'paid_late']);

/**
 * Moves payments on after their transfers or sweeps changed, and stores the events that tell about
 * it, in the transaction of the change.
 *
 * `changed` are the transfers of these payments that this transaction wrote. One that became
 * confirmed has to be passed exactly once, because its amount is added to the totals here.
 */
export async function applyTransitions(
  manager: EntityManager,
  digests: readonly Buffer[],
  changed: readonly TransferEntity[] = [],
): Promise<void> {
  const payments = await lockPayments(manager, digests);
  await updateUnsweptBalances(
    manager,
    changed.filter(({ status }) => status === 'confirmed'),
  );
  const unconfirmed = await readUnconfirmed(manager, digests);
  const balances = await readBalances(manager, digests);
  const transfers = Map.groupBy(changed, ({ digest }) => digest?.toString('hex'));
  const moved = payments.flatMap((payment) => {
    const key = payment.digest.toString('hex');
    const facts = { ...NO_FACTS, ...unconfirmed.get(key), ...balances.get(key) };
    return movePayment(payment, facts, transfers.get(key) ?? []);
  });
  if (moved.length === 0) return;
  await savePayments(manager, moved);
  await storeEvents(manager, moved);
}

/**
 * Locks in one order, so that two transactions never wait for each other. `NO KEY` lets others insert
 * rows that point at the payments.
 */
export async function lockPayments(
  manager: EntityManager,
  digests: readonly Buffer[],
): Promise<PaymentEntity[]> {
  return manager
    .createQueryBuilder(PaymentEntity, 'p')
    .setLock('for_no_key_update')
    .where('p.digest = ANY(:digests)', { digests })
    .orderBy('p.digest')
    .getMany();
}

/**
 * Asks for all payments at once. Postgres does not know how many transfers are unconfirmed, and
 * asked for one payment at a time it can read all of them each time.
 */
async function readUnconfirmed(
  manager: EntityManager,
  digests: readonly Buffer[],
): Promise<ReadonlyMap<string, UnconfirmedRow>> {
  const rows = await manager.query<UnconfirmedRow[]>(
    `SELECT digest, coalesce(sum(amount) FILTER (WHERE match = 'expected'), 0)::text AS pending,
            bool_or(match = 'swept') AS has_sweep
     FROM transfers
     WHERE digest = ANY($1::bytea[]) AND status = 'detected'
     GROUP BY digest`,
    [digests],
  );
  return new Map(rows.map((row) => [row.digest.toString('hex'), row]));
}

async function readBalances(
  manager: EntityManager,
  digests: readonly Buffer[],
): Promise<ReadonlyMap<string, BalancesRow>> {
  const rows = await manager.query<BalancesRow[]>(
    `SELECT b.digest,
            bool_or(b.asset = p.asset AND b.amount > 0) AS is_unswept,
            bool_or(b.is_refused) AS is_refused,
            bool_or(b.operator_tx_id IS NOT NULL OR b.attempts > 0 AND b.last_error IS NULL)
              AS is_being_swept,
            bool_or(b.attempts >= $2 AND b.last_error IS NOT NULL) AS has_forward_failed
     FROM unswept_balances b JOIN payments p USING (digest)
     WHERE b.digest = ANY($1::bytea[])
     GROUP BY b.digest`,
    [digests, FAILED_AFTER_TRIES],
  );
  return new Map(rows.map((row) => [row.digest.toString('hex'), row]));
}

function movePayment(
  payment: PaymentEntity,
  facts: Facts,
  changed: readonly TransferEntity[],
): MovedPayment[] {
  const { received, paidAt, events } = countTransfers(payment, BigInt(facts.pending), changed);
  const hasReceived = (mismatch: string): boolean =>
    payment.exceptions.includes(mismatch) ||
    changed.some(({ match, status }) => match === mismatch && status === 'confirmed');
  const state = computeState(termsOf(payment), {
    received,
    hasWrongAsset: hasReceived('wrong_asset'),
    hasWrongNetwork: hasReceived('wrong_network'),
    isUnswept: facts.is_unswept,
    isBeingSwept: facts.is_being_swept || facts.has_sweep,
    isRefused: facts.is_refused,
    hasForwardFailed: facts.has_forward_failed,
  });

  const isSame =
    payment.status === state.status &&
    payment.amountStatus === state.amountStatus &&
    payment.settlementStatus === state.settlementStatus &&
    payment.exceptions.join() === state.exceptions.join() &&
    BigInt(payment.receivedPending) === received.pending;
  if (isSame && changed.length === 0) return [];

  const next = Object.assign(payment, {
    ...state,
    exceptions: [...state.exceptions],
    receivedConfirmed: received.confirmed.toString(10),
    receivedInTime: received.inTime.toString(10),
    receivedPending: received.pending.toString(10),
    paidAt: payment.paidAt ?? (PAID_STATUSES.has(state.amountStatus) ? paidAt : null),
    stateVersion: payment.stateVersion + 1,
  });
  return [{ payment: next, events }];
}

function countTransfers(
  payment: PaymentEntity,
  pending: bigint,
  changed: readonly TransferEntity[],
): { received: Received; paidAt: Date | null; events: readonly PaymentEvent[] } {
  const terms = termsOf(payment);
  const digest = payment.digest.toString('hex');
  const events: PaymentEvent[] = [];
  let paidAt: Date | null = null;
  let received: Received = {
    confirmed: BigInt(payment.receivedConfirmed),
    inTime: BigInt(payment.receivedInTime),
    pending,
  };
  for (const transfer of changed) {
    const cause =
      transfer.direction === 'in'
        ? { transfer: projectTransfer(transfer) }
        : { settlement: projectSettlement(transfer) };
    for (const event of listTransferEvents({ digest, terms, before: received, transfer })) {
      events.push({ ...event, cause });
      if (event.type === 'payment.confirmed') paidAt ??= transfer.blockTime;
    }
    received = addTransfer(terms, received, transfer);
  }
  return { received, paidAt, events };
}

function termsOf(payment: PaymentEntity): PaymentTerms {
  return {
    kind: payment.kind,
    amount: payment.amount === null ? null : BigInt(payment.amount),
    quoteExpiry: payment.quoteExpiry,
    toleranceBps: payment.toleranceBps,
    sweepThreshold: BigInt(payment.sweepThreshold),
  };
}

async function savePayments(
  manager: EntityManager,
  moved: readonly MovedPayment[],
): Promise<void> {
  const rows = moved.map(({ payment }) => ({
    digest: toByteaText(payment.digest),
    status: payment.status,
    amount_status: payment.amountStatus,
    settlement_status: payment.settlementStatus,
    exceptions: payment.exceptions,
    received_confirmed: payment.receivedConfirmed,
    received_in_time: payment.receivedInTime,
    received_pending: payment.receivedPending,
    paid_at: payment.paidAt,
    state_version: payment.stateVersion,
  }));
  await manager.query(
    `UPDATE payments
     SET status = next.status,
         amount_status = next.amount_status,
         settlement_status = next.settlement_status,
         exceptions = next.exceptions,
         received_confirmed = next.received_confirmed,
         received_in_time = next.received_in_time,
         received_pending = next.received_pending,
         paid_at = next.paid_at,
         state_version = next.state_version,
         updated_at = now()
     FROM jsonb_populate_recordset(NULL::payments, $1::jsonb) AS next
     WHERE payments.digest = next.digest`,
    [JSON.stringify(rows)],
  );
}

/** Every change stores an event, as open checkout pages learn about it from there. */
async function storeEvents(
  manager: EntityManager,
  moved: readonly MovedPayment[],
): Promise<void> {
  const viewed = await viewPayments(
    manager,
    moved.map(({ payment }) => payment),
  );
  const events = new Map(moved.map((move) => [move.payment, move.events]));
  const told = await insertEvents(manager, viewed, (payment) => events.get(payment) ?? []);
  const untold = viewed.filter(({ payment }) => !told.has(payment.digest.toString('hex')));
  await insertEvents(manager, untold, (payment) => [stateChangedEvent(payment)]);
  await manager.query('NOTIFY zkpay_events');
}

function stateChangedEvent(payment: PaymentEntity): PaymentEvent {
  const type = INTERNAL_STATE_CHANGED_EVENT;
  const version = `${payment.digest.toString('hex')}:${String(payment.stateVersion)}`;
  return { type, dedupeKey: `${type}:${version}`, cause: {} };
}

async function insertEvents(
  manager: EntityManager,
  viewed: readonly ViewedPayment[],
  listEvents: (payment: PaymentEntity) => readonly PaymentEvent[],
): Promise<ReadonlySet<string>> {
  if (viewed.length === 0) return new Set();
  const rows = viewed.map(({ payment, view }) => ({
    digest: toByteaText(payment.digest),
    merchant_id: payment.merchantId,
    view,
    events: listEvents(payment).map(({ type, dedupeKey, cause }, position) => ({
      position,
      id: generateEventId(),
      type,
      dedupe_key: dedupeKey,
      cause,
    })),
  }));
  const inserted = await manager.query<{ digest: Buffer }[]>(
    `INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
     SELECT event.id, event.type, payment.digest, payment.merchant_id,
            jsonb_build_object('payment', payment.view) || event.cause, event.dedupe_key
     FROM jsonb_to_recordset($1::jsonb)
            AS payment (digest bytea, merchant_id uuid, view jsonb, events jsonb),
          jsonb_to_recordset(payment.events)
            AS event (position int, id text, type text, dedupe_key text, cause jsonb)
     ORDER BY payment.digest, event.position
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING digest`,
    [JSON.stringify(rows)],
  );
  return new Set(inserted.map(({ digest }) => digest.toString('hex')));
}
