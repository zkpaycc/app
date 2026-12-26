import {
  INTERNAL_STATE_CHANGED_EVENT,
  computeState,
  countTransfers,
  generateEventId,
  goalOf,
  type PaymentEvent,
  type PaymentSoFar,
} from '@app/domain';
import type { EntityManager } from 'typeorm';
import { PaymentEntity, type TransferEntity } from './entities/index.js';
import { recordForwards } from './forwards.js';
import { updatePaidAt, type CountedPayment } from './paid-at.js';
import { viewPayments } from './payment-views.js';
import { toByteaText } from './query-utils.js';
import { readUnsweptFacts, updateUnsweptBalances, type UnsweptFacts } from './unswept-balances.js';
import { wakeRelay } from './webhook-deliveries.js';

interface MovedPayment extends CountedPayment {
  readonly events: readonly PaymentEvent[];
}

interface ToldPayment extends Pick<MovedPayment, 'payment' | 'events'> {
  readonly shared: object;
}

interface UnconfirmedRow {
  readonly digest: Buffer;
  readonly pending: string;
  readonly has_sweep: boolean;
}

type Facts = Omit<UnconfirmedRow & UnsweptFacts, 'digest'>;

const NO_FACTS: Facts = {
  pending: '0',
  has_sweep: false,
  is_unswept: false,
  is_refused: false,
  is_being_swept: false,
  has_forward_failed: false,
};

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
  const confirmed = changed.filter(({ status }) => status === 'confirmed');
  await updateUnsweptBalances(manager, confirmed);
  await recordForwards(manager, confirmed);
  const unconfirmed = await readUnconfirmed(manager, digests);
  const unswept = await readUnsweptFacts(manager, digests);
  const transfers = Map.groupBy(changed, ({ digest }) => digest?.toString('hex'));
  const moved = payments.flatMap((payment) => {
    const key = payment.digest.toString('hex');
    const facts = { ...NO_FACTS, ...unconfirmed.get(key), ...unswept.get(key) };
    return movePayment(payment, facts, transfers.get(key) ?? []);
  });
  if (moved.length === 0) return;
  await updatePaidAt(manager, moved);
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

function movePayment(
  payment: PaymentEntity,
  facts: Facts,
  changed: readonly TransferEntity[],
): MovedPayment[] {
  const before = toPaymentSoFar(payment, facts);
  const { received, events } = countTransfers(before, changed);
  const hasReceived = (mismatch: string): boolean =>
    payment.exceptions.includes(mismatch) ||
    changed.some(({ match, status }) => match === mismatch && status === 'confirmed');
  const state = computeState(before.terms, {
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

  Object.assign(payment, {
    ...state,
    exceptions: [...state.exceptions],
    receivedConfirmed: received.confirmed.toString(10),
    receivedInTime: received.inTime.toString(10),
    receivedPending: received.pending.toString(10),
    stateVersion: payment.stateVersion + 1,
  });
  return [{ payment, goal: goalOf(before.terms), changed, events }];
}

function toPaymentSoFar(payment: PaymentEntity, { pending }: Facts): PaymentSoFar {
  return {
    digest: payment.digest.toString('hex'),
    terms: {
      kind: payment.kind,
      amount: payment.amount === null ? null : BigInt(payment.amount),
      quoteExpiry: payment.quoteExpiry,
      toleranceBps: payment.toleranceBps,
      sweepThreshold: BigInt(payment.sweepThreshold),
    },
    received: {
      confirmed: BigInt(payment.receivedConfirmed),
      inTime: BigInt(payment.receivedInTime),
      pending: BigInt(pending),
    },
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

/** Every change stores an event, as the relay tells open checkout pages about it from there. */
async function storeEvents(
  manager: EntityManager,
  moved: readonly MovedPayment[],
): Promise<void> {
  const telling = moved.filter(({ events }) => events.length > 0);
  const viewed = await viewPayments(
    manager,
    telling.map(({ payment }) => payment),
  );
  const told = await insertEvents(
    manager,
    telling.map((move, i) => ({ ...move, shared: { payment: viewed[i]?.view } })),
  );
  const untold = moved.filter(({ payment }) => !told.has(payment.digest.toString('hex')));
  await insertEvents(
    manager,
    untold.map(({ payment }) => ({ payment, events: [stateChangedEvent(payment)], shared: {} })),
  );
  await wakeRelay(manager);
}

function stateChangedEvent(payment: PaymentEntity): PaymentEvent {
  const type = INTERNAL_STATE_CHANGED_EVENT;
  const version = `${payment.digest.toString('hex')}:${String(payment.stateVersion)}`;
  return { type, dedupeKey: `${type}:${version}`, cause: {} };
}

/** Returns the digests of the payments that have a new event, in hex. */
async function insertEvents(
  manager: EntityManager,
  told: readonly ToldPayment[],
): Promise<ReadonlySet<string>> {
  if (told.length === 0) return new Set();
  const rows = told.map(({ payment, events, shared }) => ({
    digest: toByteaText(payment.digest),
    merchant_id: payment.merchantId,
    livemode: payment.livemode,
    shared,
    events: events.map(({ type, dedupeKey, cause }, position) => ({
      position,
      id: generateEventId(),
      type,
      dedupe_key: dedupeKey,
      cause,
    })),
  }));
  const inserted = await manager.query<{ digest: Buffer }[]>(
    `INSERT INTO events (id, type, digest, merchant_id, livemode, data, dedupe_key)
     SELECT event.id, event.type, payment.digest, payment.merchant_id, payment.livemode,
            payment.shared || event.cause, event.dedupe_key
     FROM jsonb_to_recordset($1::jsonb)
            AS payment (digest bytea, merchant_id uuid, livemode boolean, shared jsonb, events jsonb),
          jsonb_to_recordset(payment.events)
            AS event (position int, id text, type text, dedupe_key text, cause jsonb)
     ORDER BY payment.digest, event.position
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING digest`,
    [JSON.stringify(rows)],
  );
  return new Set(inserted.map(({ digest }) => digest.toString('hex')));
}
