import type {
  PayerPaymentProjection,
  PayerSettlementProjection,
  PayerTransferProjection,
} from '../projection/index.js';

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

export const INTERNAL_STATE_CHANGED_EVENT = 'payment.state_changed';

export interface PaymentEventData {
  readonly payment: PayerPaymentProjection;
  readonly transfer?: PayerTransferProjection;
  readonly settlement?: PayerSettlementProjection;
}

export interface DestinationChange {
  readonly action: 'add' | 'change' | 'retire';
  readonly family: string;
  readonly network: string;
  readonly livemode: boolean;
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
