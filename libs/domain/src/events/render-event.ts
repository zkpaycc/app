import {
  formatUtcSeconds,
  sortMetadataEntriesUtf8,
  type PayerPaymentProjection,
  type PayerSettlementProjection,
  type PayerTransferProjection,
} from '../projection/index.js';
import type {
  DestinationChangeData,
  EventData,
  PaymentEventData,
  WebhookPingData,
} from './event-types.js';

export const MAX_WEBHOOK_BODY_BYTES = 65_536;
export const WEBHOOK_ENVELOPE_VERSION = 2;

export class WebhookBodyTooLargeError extends Error {
  override readonly name = 'WebhookBodyTooLargeError';

  constructor(eventId: string, byteLength: number) {
    super(
      `Event ${eventId} takes ${String(byteLength)} bytes, more than the ${String(MAX_WEBHOOK_BODY_BYTES)} a webhook may have`,
    );
  }
}

export interface RenderableEvent {
  readonly id: string;
  readonly type: string;
  readonly createdAt: Date;
  readonly data: EventData;
}

type Render<T> = (value: T) => string;
/** How to write each field, in the order they are written. */
type Fields<T> = { readonly [K in keyof T]-?: Render<T[K]> };

/**
 * The same event always gives the same bytes: Postgres gives the keys of stored JSON back in its
 * own order, so every object is written field by field.
 */
export function renderEvent(event: RenderableEvent): Uint8Array {
  const body = new TextEncoder().encode(
    renderEnvelope({
      object: 'event',
      id: event.id,
      type: event.type,
      version: WEBHOOK_ENVELOPE_VERSION,
      created_at: formatUtcSeconds(event.createdAt),
      data: event.data,
    }),
  );
  if (body.length > MAX_WEBHOOK_BODY_BYTES) {
    throw new WebhookBodyTooLargeError(event.id, body.length);
  }
  return body;
}

const json = (value: unknown): string => JSON.stringify(value ?? null);

const renderObject =
  <T extends object>(fields: Fields<T>): Render<T> =>
  (value) => {
    const members = Object.keys(fields).map((key) => {
      const field = key as keyof T;
      return `${json(key)}:${fields[field](value[field])}`;
    });
    return `{${members.join(',')}}`;
  };

const renderList =
  <T>(render: Render<T>): Render<readonly T[]> =>
  (values) =>
    `[${values.map(render).join(',')}]`;

const renderMetadata: Render<Readonly<Record<string, string>>> = (metadata) => {
  const members = sortMetadataEntriesUtf8(metadata).map(
    ([key, value]) => `${json(key)}:${json(value)}`,
  );
  return `{${members.join(',')}}`;
};

const renderTransfer = renderObject<PayerTransferProjection>({
  network: json,
  tx_hash: json,
  source: json,
  asset: json,
  amount: json,
  from: json,
  status: json,
  block_number: json,
  block_time: json,
  match: json,
});

const renderSettlement = renderObject<PayerSettlementProjection>({
  network: json,
  tx_hash: json,
  asset: json,
  merchant_amount: json,
  fee_amount: json,
  kind: json,
  swept_by: json,
  block_time: json,
});

const renderPayment = renderObject<PayerPaymentProjection>({
  id: json,
  digest: json,
  ref: json,
  scheme: json,
  network: json,
  anchor: json,
  destination: json,
  deposit_address: json,
  asset: json,
  amount: json,
  quote_expiry: json,
  kind: json,
  livemode: json,
  status: json,
  amount_status: json,
  settlement_status: json,
  destination_retired_at: json,
  tolerance_bps: json,
  received: renderObject<PayerPaymentProjection['received']>({ confirmed: json, pending: json }),
  transfers: renderList(renderTransfer),
  settlements: renderList(renderSettlement),
  exceptions: json,
  metadata: renderMetadata,
  redirect_url: json,
  created_at: json,
  sequence: json,
});

const renderDestinationChange = renderObject<DestinationChangeData>({
  merchant_id: json,
  change: renderObject<DestinationChangeData['change']>({
    id: json,
    action: json,
    family: json,
    old: json,
    new: json,
    signed_by: json,
    applied_at: json,
  }),
});

const renderPing = renderObject<WebhookPingData>({ merchant_id: json, endpoint_id: json });

function renderPaymentEvent({ payment, transfer, settlement }: PaymentEventData): string {
  const members = [
    `"payment":${renderPayment(payment)}`,
    ...(transfer === undefined ? [] : [`"transfer":${renderTransfer(transfer)}`]),
    ...(settlement === undefined ? [] : [`"settlement":${renderSettlement(settlement)}`]),
  ];
  return `{${members.join(',')}}`;
}

function renderData(data: EventData): string {
  if ('payment' in data) return renderPaymentEvent(data);
  return 'change' in data ? renderDestinationChange(data) : renderPing(data);
}

const renderEnvelope = renderObject<{
  readonly object: 'event';
  readonly id: string;
  readonly type: string;
  readonly version: number;
  readonly created_at: string;
  readonly data: EventData;
}>({
  object: json,
  id: json,
  type: json,
  version: json,
  created_at: json,
  data: renderData,
});
