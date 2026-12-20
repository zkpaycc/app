import {
  formatUtcSeconds,
  sortMetadataEntriesUtf8,
  type PayerPaymentProjection,
  type PayerSettlementProjection,
  type PayerTransferProjection,
} from '../projection/index.js';

export const MAX_WEBHOOK_BODY_BYTES = 65536;
export const WEBHOOK_ARRAY_CAP = 20;

export const KNOWN_EVENT_TYPES = Object.freeze([
  'payment.seen',
  'payment.partial',
  'payment.confirmed',
  'payment.overpaid',
  'payment.wrong_asset',
  'payment.wrong_network',
  'payment.forwarded',
  'payment.deferred',
  'destination.changed',
  'webhook.ping',
] as const);

export const INTERNAL_STATE_CHANGED_EVENT = 'payment.state_changed' as const;

export class WebhookBodyTooLargeError extends Error {
  readonly eventId: string;
  readonly byteLength: number;

  constructor(eventId: string, byteLength: number) {
    super(
      `Webhook event ${eventId} rendered to ${String(byteLength)} bytes, exceeding MAX_WEBHOOK_BODY_BYTES (${String(MAX_WEBHOOK_BODY_BYTES)})`,
    );
    this.name = 'WebhookBodyTooLargeError';
    this.eventId = eventId;
    this.byteLength = byteLength;
  }
}

export interface DestinationChangeData {
  readonly merchant_id: string;
  readonly change: {
    readonly id: string;
    readonly action: 'add' | 'change' | 'retire';
    readonly family: string;
    readonly old: string | null;
    readonly new: string | null;
    readonly signed_by: string;
    readonly applied_at: string;
  };
}

export interface WebhookPingData {
  readonly merchant_id: string;
  readonly endpoint_id: string;
}

export interface PaymentEventData {
  readonly payment: PayerPaymentProjection & { readonly sequence: number };
  readonly transfer?: PayerTransferProjection;
  readonly settlement?: PayerSettlementProjection;
}

export type EventDataPayload =
  | PaymentEventData
  | DestinationChangeData
  | WebhookPingData
  | Readonly<Record<string, unknown>>;

export interface EventRowLike {
  readonly id: string;
  readonly type: string;
  readonly created_at: Date | string;
  readonly data: EventDataPayload;
}

/**
 * Builds frozen `events.data` for a `payment.*` event (`API-03`, `WH-01`), capping
 * `transfers` and `settlements` to the newest 20 entries (ascending) while always preserving
 * the triggering `transfer` or `settlement`.
 */
export function buildPaymentEventData(
  projection: PayerPaymentProjection,
  sequence: number,
  trigger?: {
    readonly transfer?: PayerTransferProjection;
    readonly settlement?: PayerSettlementProjection;
  },
): PaymentEventData {
  const transfers =
    projection.transfers.length > WEBHOOK_ARRAY_CAP
      ? projection.transfers.slice(projection.transfers.length - WEBHOOK_ARRAY_CAP)
      : projection.transfers;
  const settlements =
    projection.settlements.length > WEBHOOK_ARRAY_CAP
      ? projection.settlements.slice(projection.settlements.length - WEBHOOK_ARRAY_CAP)
      : projection.settlements;

  return {
    payment: {
      ...projection,
      transfers,
      settlements,
      sequence,
    },
    ...(trigger?.transfer !== undefined ? { transfer: trigger.transfer } : {}),
    ...(trigger?.settlement !== undefined ? { settlement: trigger.settlement } : {}),
  };
}

function jStr(value: string): string {
  return JSON.stringify(value);
}

function jNullableStr(value: string | null | undefined): string {
  return value === null || value === undefined ? 'null' : jStr(value);
}

function jNullableNum(value: number | null | undefined): string {
  return value === null || value === undefined ? 'null' : String(value);
}

function renderMetadata(metadata: Readonly<Record<string, string>>): string {
  const entries = sortMetadataEntriesUtf8(metadata);
  const parts = entries.map(([k, v]) => `${jStr(k)}:${jStr(v)}`);
  return `{${parts.join(',')}}`;
}

function renderTransfer(t: PayerTransferProjection): string {
  return (
    `{"network":${jStr(t.network)}` +
    `,"tx_hash":${jStr(t.tx_hash)}` +
    `,"source":${jStr(t.source)}` +
    `,"asset":${jStr(t.asset)}` +
    `,"amount":${jStr(t.amount)}` +
    `,"from":${jNullableStr(t.from)}` +
    `,"status":${jStr(t.status)}` +
    `,"confirmations":${jNullableNum(t.confirmations)}` +
    `,"confirmations_required":${jNullableNum(t.confirmations_required)}` +
    `,"block_number":${jStr(t.block_number)}` +
    `,"block_time":${jStr(t.block_time)}` +
    `,"match":${jStr(t.match)}}`
  );
}

function renderSettlement(s: PayerSettlementProjection): string {
  return (
    `{"network":${jStr(s.network)}` +
    `,"tx_hash":${jStr(s.tx_hash)}` +
    `,"asset":${jStr(s.asset)}` +
    `,"merchant_amount":${jStr(s.merchant_amount)}` +
    `,"fee_amount":${jStr(s.fee_amount)}` +
    `,"kind":${jStr(s.kind)}` +
    `,"swept_by":${jNullableStr(s.swept_by)}` +
    `,"block_time":${jStr(s.block_time)}}`
  );
}

function renderPaymentProjection(p: PayerPaymentProjection & { readonly sequence: number }): string {
  const transfersJson = `[${p.transfers.map(renderTransfer).join(',')}]`;
  const settlementsJson = `[${p.settlements.map(renderSettlement).join(',')}]`;
  const exceptionsJson = `[${p.exceptions.map(jStr).join(',')}]`;
  return (
    `{"id":${jStr(p.id)}` +
    `,"digest":${jStr(p.digest)}` +
    `,"ref":${jStr(p.ref)}` +
    `,"scheme":${jStr(p.scheme)}` +
    `,"network":${jStr(p.network)}` +
    `,"anchor":${jStr(p.anchor)}` +
    `,"destination":${jStr(p.destination)}` +
    `,"deposit_address":${jStr(p.deposit_address)}` +
    `,"asset":${jStr(p.asset)}` +
    `,"amount":${jNullableStr(p.amount)}` +
    `,"quote_expiry":${jNullableStr(p.quote_expiry)}` +
    `,"kind":${jStr(p.kind)}` +
    `,"livemode":${p.livemode ? 'true' : 'false'}` +
    `,"status":${jStr(p.status)}` +
    `,"amount_status":${jStr(p.amount_status)}` +
    `,"settlement_status":${jStr(p.settlement_status)}` +
    `,"destination_retired_at":${jNullableStr(p.destination_retired_at)}` +
    `,"tolerance_bps":${String(p.tolerance_bps)}` +
    `,"received":{"confirmed":${jStr(p.received.confirmed)},"pending":${jStr(p.received.pending)}}` +
    `,"transfers":${transfersJson}` +
    `,"settlements":${settlementsJson}` +
    `,"exceptions":${exceptionsJson}` +
    `,"metadata":${renderMetadata(p.metadata)}` +
    `,"redirect_url":${jNullableStr(p.redirect_url)}` +
    `,"order":${jNullableStr(p.order)}` +
    `,"created_at":${jStr(p.created_at)}` +
    `,"sequence":${String(p.sequence)}}`
  );
}

function renderGenericValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return jStr(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return `[${value.map(renderGenericValue).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')),
  );
  return `{${entries.map(([k, v]) => `${jStr(k)}:${renderGenericValue(v)}`).join(',')}}`;
}

function renderEventData(type: string, data: EventDataPayload): string {
  if (type.startsWith('payment.') && 'payment' in data) {
    const pd = data as PaymentEventData;
    const parts = [`"payment":${renderPaymentProjection(pd.payment)}`];
    if (pd.transfer !== undefined) {
      parts.push(`"transfer":${renderTransfer(pd.transfer)}`);
    }
    if (pd.settlement !== undefined) {
      parts.push(`"settlement":${renderSettlement(pd.settlement)}`);
    }
    return `{${parts.join(',')}}`;
  }

  if (type === 'destination.changed' && 'change' in data && 'merchant_id' in data) {
    const dc = data as DestinationChangeData;
    const c = dc.change;
    return (
      `{"merchant_id":${jStr(dc.merchant_id)}` +
      `,"change":{"id":${jStr(c.id)}` +
      `,"action":${jStr(c.action)}` +
      `,"family":${jStr(c.family)}` +
      `,"old":${jNullableStr(c.old)}` +
      `,"new":${jNullableStr(c.new)}` +
      `,"signed_by":${jStr(c.signed_by)}` +
      `,"applied_at":${jStr(c.applied_at)}}}`
    );
  }

  if (type === 'webhook.ping' && 'merchant_id' in data && 'endpoint_id' in data) {
    const wp = data as WebhookPingData;
    return `{"merchant_id":${jStr(wp.merchant_id)},"endpoint_id":${jStr(wp.endpoint_id)}}`;
  }

  return renderGenericValue(data);
}

/**
 * Hand-written deterministic webhook envelope v2 serializer (`05-backend/webhooks.md` "Serialization rules").
 * Never relies on JS object key ordering (immune to `pg` jsonb key reordering and integer-like key hoisting).
 * Throws `WebhookBodyTooLargeError` when output exceeds `MAX_WEBHOOK_BODY_BYTES` (65,536 bytes).
 */
export function renderEvent(event: EventRowLike, envelopeVersion: 2): Uint8Array {
  const createdAt = formatUtcSeconds(event.created_at);
  const dataJson = renderEventData(event.type, event.data);
  const json =
    `{"object":"event"` +
    `,"id":${jStr(event.id)}` +
    `,"type":${jStr(event.type)}` +
    `,"version":${String(envelopeVersion)}` +
    `,"created_at":${jStr(createdAt)}` +
    `,"data":${dataJson}}`;

  const bytes = new TextEncoder().encode(json);
  if (bytes.length > MAX_WEBHOOK_BODY_BYTES) {
    throw new WebhookBodyTooLargeError(event.id, bytes.length);
  }
  return bytes;
}
