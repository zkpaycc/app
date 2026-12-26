export const PAYMENT_KINDS = ['single', 'reusable', 'per_customer'] as const;

export const AMOUNT_STATUSES = [
  'waiting',
  'seen',
  'arrivals',
  'below_minimum',
  'partial',
  'paid',
  'paid_within_tolerance',
  'paid_late',
  'overpaid',
  'wrong_asset',
  'wrong_network',
] as const;

export const PAYMENT_STATUSES = [...AMOUNT_STATUSES, 'held'] as const;

export const SETTLEMENT_STATUSES = ['none', 'pending', 'forwarded', 'held'] as const;

export const PAYMENT_EXCEPTIONS = [
  'below_minimum',
  'forward_failed',
  'held',
  'late',
  'overpaid',
  'wrong_asset',
  'wrong_network',
] as const;

export const PAYMENT_RESOLUTIONS = ['marked_paid', 'refunded', 'ignored'] as const;

export type AmountStatus = (typeof AMOUNT_STATUSES)[number];
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export type SettlementStatus = (typeof SETTLEMENT_STATUSES)[number];
export type PaymentException = (typeof PAYMENT_EXCEPTIONS)[number];
export type PaymentResolution = (typeof PAYMENT_RESOLUTIONS)[number];
