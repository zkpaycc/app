import type { DataSource } from 'typeorm';
import type { LiveUpdate } from './live-updates.js';
import type { Webhook } from './shop.js';

export interface PaymentEvent {
  readonly id: string;
  readonly at: number;
  readonly paymentId: string;
  readonly sequence: number;
}

export interface Delay {
  /** When it happened. */
  readonly at: number;
  readonly tookMs: number;
}

/**
 * The events that show a payment, with their exact times, as a webhook names only the second. Our
 * internal ones show nothing.
 */
export function readEvents(dataSource: DataSource, since: number): Promise<PaymentEvent[]> {
  return dataSource.query<PaymentEvent[]>(
    `SELECT id, (extract(epoch FROM created_at) * 1000)::float8 AS at,
            data->'payment'->>'id' AS "paymentId", (data->'payment'->>'sequence')::int AS sequence
     FROM events
     WHERE created_at >= to_timestamp($1::float8 / 1000) AND data ? 'payment'`,
    [since],
  );
}

export function webhookDelays(
  events: readonly PaymentEvent[],
  webhooks: readonly Webhook[],
): Delay[] {
  const times = new Map(events.map(({ id, at }) => [id, at]));
  const aboutPayments = webhooks.filter(({ event }) => event.data.payment !== undefined);
  return aboutPayments.map(({ event, at: arrivedAt }) => {
    const at = times.get(event.id);
    if (at === undefined) throw new Error(`The database does not know event ${event.id}`);
    return { at, tookMs: arrivedAt - at };
  });
}

/** Until a page shows the payment as it was after the event, or a newer state. */
export function liveUpdateDelays(
  events: readonly PaymentEvent[],
  updates: readonly LiveUpdate[],
): Delay[] {
  const updatesOf = Map.groupBy(updates, ({ payment }) => payment.id);
  return events.map(({ at, paymentId, sequence }) => {
    const shown = updatesOf.get(paymentId)?.find(({ payment }) => payment.sequence >= sequence);
    return { at, tookMs: (shown?.at ?? Infinity) - at };
  });
}
