import type {
  PayerPaymentProjection,
  PayerSettlementProjection,
  PayerTransferProjection,
} from '../projection/index.js';

/** The events a webhook endpoint can subscribe to. */
export const KNOWN_EVENT_TYPES = [
  'payment.seen',
  'payment.dropped',
  'payment.partial',
  'payment.confirmed',
  'payment.overpaid',
  'payment.wrong_asset',
  'payment.wrong_network',
  'payment.forwarded',
  'payment.deferred',
  'destination.changed',
  'webhook.ping',
] as const;

/**
 * Tells open checkout pages about a change that has no event of its own. Never sent as a webhook, so
 * its `data` is empty.
 */
export const INTERNAL_STATE_CHANGED_EVENT = 'payment.state_changed';

export interface PaymentEventData {
  readonly payment: PayerPaymentProjection;
  readonly transfer?: PayerTransferProjection;
  readonly settlement?: PayerSettlementProjection;
}

export interface DestinationChange {
  readonly action: 'add' | 'change' | 'retire';
  readonly family: string;
  readonly old: string | null;
  readonly new: string | null;
}

export interface DestinationChangeData {
  readonly merchant_id: string;
  readonly change: DestinationChange & {
    readonly id: string;
    readonly signed_by: string;
    readonly applied_at: string;
  };
}

export interface WebhookPingData {
  readonly merchant_id: string;
  readonly endpoint_id: string;
}

export type EventData = PaymentEventData | DestinationChangeData | WebhookPingData;
