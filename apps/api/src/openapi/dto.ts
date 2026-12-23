import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { BACKEND_FAMILIES } from '@app/domain';
import type {
  DestinationChangeData,
  PayerPaymentProjection,
  PayerSettlementProjection,
  PayerTransferProjection,
  PaymentEventData,
  WebhookPingData,
} from '@app/domain';

export class ApiErrorBodyDto {
  @ApiProperty({ example: 'invalid_id' })
  code!: string;

  @ApiProperty({ example: 'The id text mixes upper and lower case.' })
  message!: string;

  @ApiPropertyOptional({ example: 'id' })
  param?: string;

  @ApiProperty({ example: 'req_01JF9Q2Z8K3M4N5P6R7S8T9V0W' })
  request_id!: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  details?: Record<string, unknown>;
}

export class ApiErrorEnvelopeDto {
  @ApiProperty({ type: ApiErrorBodyDto })
  error!: ApiErrorBodyDto;
}

export class ReceivedTotalsDto {
  @ApiProperty({ example: '100000000' })
  confirmed!: string;

  @ApiProperty({ example: '0' })
  pending!: string;
}

export class PayerTransferDto implements PayerTransferProjection {
  @ApiProperty({ example: 'eip155:8453' })
  network!: string;

  @ApiProperty({ example: '0x5e1d3a76fbf824220eafc8c79ad578ad2b67d01b0c2425e2ac88d8e1ab5e6e2c' })
  tx_hash!: string;

  @ApiProperty({ example: 'log:12' })
  source!: string;

  @ApiProperty({ example: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' })
  asset!: string;

  @ApiProperty({ example: '100000000' })
  amount!: string;

  @ApiProperty({ type: String, nullable: true, example: 'eip155:8453:0x2222222222222222222222222222222222222222' })
  from!: string | null;

  @ApiProperty({ example: 'confirmed' })
  status!: string;

  @ApiProperty({ type: Number, nullable: true, example: 12 })
  confirmations!: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 12 })
  confirmations_required!: number | null;

  @ApiProperty({ example: '40211455' })
  block_number!: string;

  @ApiProperty({ example: '2025-12-31T10:22:07Z' })
  block_time!: string;

  @ApiProperty({ example: 'expected' })
  match!: string;
}

export class PayerSettlementDto implements PayerSettlementProjection {
  @ApiProperty({ example: 'eip155:8453' })
  network!: string;

  @ApiProperty({ example: '0x5e1d3a76fbf824220eafc8c79ad578ad2b67d01b0c2425e2ac88d8e1ab5e6e2c' })
  tx_hash!: string;

  @ApiProperty({ example: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' })
  asset!: string;

  @ApiProperty({ example: '99500000' })
  merchant_amount!: string;

  @ApiProperty({ example: '500000' })
  fee_amount!: string;

  @ApiProperty({ example: 'swept' })
  kind!: string;

  @ApiProperty({ type: String, nullable: true, example: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' })
  swept_by!: string | null;

  @ApiProperty({ example: '2025-12-31T10:23:00Z' })
  block_time!: string;
}

export class PaymentOwnerBlockDto {
  @ApiProperty({ type: String, nullable: true, example: 'order-4411' })
  merchant_reference!: string | null;

  @ApiProperty({ example: 'api_key:Ab3dE6gH' })
  registered_via!: string;

  @ApiProperty({ type: String, nullable: true, example: null })
  resolution!: string | null;

  @ApiProperty({ type: String, nullable: true, example: null })
  refund_tx_hash!: string | null;

  @ApiProperty({ type: 'object', nullable: true, additionalProperties: true })
  order_customer!: Record<string, unknown> | null;

  @ApiProperty({ example: '/v2/events?payment=zkpay1...' })
  deliveries_url!: string;
}

export class PaymentResponseDto implements PayerPaymentProjection {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  digest!: string;

  @ApiProperty({ example: '7W301-Z651K' })
  ref!: string;

  @ApiProperty({ example: 'eip155/1' })
  scheme!: string;

  @ApiProperty({ example: 'eip155:8453' })
  network!: string;

  @ApiProperty()
  anchor!: string;

  @ApiProperty()
  destination!: string;

  @ApiProperty()
  deposit_address!: string;

  @ApiProperty()
  asset!: string;

  @ApiProperty({ type: String, nullable: true })
  amount!: string | null;

  @ApiProperty({ type: String, nullable: true })
  quote_expiry!: string | null;

  @ApiProperty({ example: 'single' })
  kind!: string;

  @ApiProperty()
  livemode!: boolean;

  @ApiProperty({ example: 'waiting' })
  status!: string;

  @ApiProperty({ example: 'waiting' })
  amount_status!: string;

  @ApiProperty({ example: 'none' })
  settlement_status!: string;

  @ApiProperty({ type: String, nullable: true })
  destination_retired_at!: string | null;

  @ApiProperty({ example: 0 })
  tolerance_bps!: number;

  @ApiProperty({ type: ReceivedTotalsDto })
  received!: ReceivedTotalsDto;

  @ApiProperty({ type: [PayerTransferDto] })
  transfers!: PayerTransferDto[];

  @ApiProperty({ type: [PayerSettlementDto] })
  settlements!: PayerSettlementDto[];

  @ApiProperty({ type: [String] })
  exceptions!: string[];

  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' } })
  metadata!: Record<string, string>;

  @ApiProperty({ type: String, nullable: true })
  redirect_url!: string | null;

  @ApiProperty({ type: String, nullable: true })
  order!: string | null;

  @ApiProperty()
  created_at!: string;

  @ApiPropertyOptional({ type: PaymentOwnerBlockDto })
  owner?: PaymentOwnerBlockDto;

  @ApiPropertyOptional({ type: [Object] })
  warnings?: Array<{ code: string; message: string }>;
}

export class PaymentEventPaymentDto extends PaymentResponseDto {
  @ApiProperty({ example: 3 })
  sequence!: number;
}

export class PaymentEventDataDto implements PaymentEventData {
  @ApiProperty({ type: PaymentEventPaymentDto })
  payment!: PaymentEventPaymentDto;

  @ApiPropertyOptional({ type: PayerTransferDto })
  transfer?: PayerTransferDto;

  @ApiPropertyOptional({ type: PayerSettlementDto })
  settlement?: PayerSettlementDto;
}

export class DestinationChangeItemDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ enum: ['add', 'change', 'retire'] })
  action!: 'add' | 'change' | 'retire';

  @ApiProperty({ example: 'eip155' })
  family!: string;

  @ApiProperty({ type: String, nullable: true })
  old!: string | null;

  @ApiProperty({ type: String, nullable: true })
  new!: string | null;

  @ApiProperty()
  signed_by!: string;

  @ApiProperty()
  applied_at!: string;
}

export class DestinationChangeEventDataDto implements DestinationChangeData {
  @ApiProperty()
  merchant_id!: string;

  @ApiProperty({ type: DestinationChangeItemDto })
  change!: DestinationChangeItemDto;
}

export class WebhookPingEventDataDto implements WebhookPingData {
  @ApiProperty()
  merchant_id!: string;

  @ApiProperty()
  endpoint_id!: string;
}

export class PaymentWebhookEnvelopeDto {
  @ApiProperty({ example: 'event' })
  object!: 'event';

  @ApiProperty({ example: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD' })
  id!: string;

  @ApiProperty({ example: 'payment.confirmed' })
  type!: string;

  @ApiProperty({ example: 2 })
  version!: number;

  @ApiProperty({ example: '2025-12-31T10:22:31Z' })
  created_at!: string;

  @ApiProperty({ type: PaymentEventDataDto })
  data!: PaymentEventDataDto;
}

export class DestinationChangedWebhookEnvelopeDto {
  @ApiProperty({ example: 'event' })
  object!: 'event';

  @ApiProperty({ example: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD' })
  id!: string;

  @ApiProperty({ example: 'destination.changed' })
  type!: 'destination.changed';

  @ApiProperty({ example: 2 })
  version!: number;

  @ApiProperty()
  created_at!: string;

  @ApiProperty({ type: DestinationChangeEventDataDto })
  data!: DestinationChangeEventDataDto;
}

export class WebhookPingEnvelopeDto {
  @ApiProperty({ example: 'event' })
  object!: 'event';

  @ApiProperty({ example: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD' })
  id!: string;

  @ApiProperty({ example: 'webhook.ping' })
  type!: 'webhook.ping';

  @ApiProperty({ example: 2 })
  version!: number;

  @ApiProperty()
  created_at!: string;

  @ApiProperty({ type: WebhookPingEventDataDto })
  data!: WebhookPingEventDataDto;
}

export class RegisterPaymentRequestDto {
  @ApiProperty({ description: 'Canonical bech32m v2 payment ID (zkpay1...)' })
  id!: string;

  @ApiPropertyOptional({ description: 'Deposit address derived locally by caller for mismatch check' })
  deposit_address?: string;

  @ApiPropertyOptional({
    description: 'Payment kind (open enum; known launch values: single, reusable, per_customer)',
    example: 'single',
  })
  kind?: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' } })
  metadata?: Record<string, string>;

  @ApiPropertyOptional()
  merchant_reference?: string;

  @ApiPropertyOptional()
  redirect_url?: string;

  @ApiPropertyOptional({ description: 'Anonymous callers only; authenticated accounts register webhook endpoints' })
  webhook_url?: string;
}

export class PaymentListResponseDto {
  @ApiProperty({ type: [PaymentResponseDto] })
  data!: PaymentResponseDto[];

  @ApiProperty({ type: String, nullable: true })
  next_cursor!: string | null;
}

export class CreateOrderRequestDto {
  @ApiProperty({ type: [String], description: '1 to 10 registered canonical payment IDs (zkpay1...)' })
  payments!: string[];

  @ApiPropertyOptional()
  label?: string;

  @ApiPropertyOptional({ type: [Object] })
  line_items?: unknown[];

  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  fiat?: { currency: string; total: string };

  @ApiProperty({
    type: 'object',
    selfRequired: false,
    properties: { name: { type: 'string', minLength: 1, maxLength: 200 } },
    required: ['name'],
    additionalProperties: false,
  })
  customer?: { name: string };

  @ApiPropertyOptional()
  due_date?: string;
}

export class OrderFiatDto {
  @ApiProperty({ example: 'USD' })
  currency!: string;

  @ApiProperty({ example: '25.00' })
  total!: string;
}

export class OrderResponseDto {
  @ApiProperty({ example: '01H9X3Y5Z7K2' })
  handle!: string;

  @ApiProperty({ example: 'open' })
  status!: string;

  @ApiProperty({ type: String, nullable: true })
  label!: string | null;

  @ApiProperty({ type: [Object] })
  line_items!: unknown[];

  @ApiProperty({ type: OrderFiatDto, nullable: true })
  fiat!: OrderFiatDto | null;

  @ApiProperty({ type: String, nullable: true })
  due_date!: string | null;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true, nullable: true })
  customer?: Record<string, unknown> | null;

  @ApiProperty({ type: [PaymentResponseDto] })
  payments!: PaymentResponseDto[];

  @ApiProperty({ example: 'https://pay.zkpay.cc/o/01H9X3Y5Z7K2' })
  short_url!: string;

  @ApiProperty()
  created_at!: string;
}

export class OrderListResponseDto {
  @ApiProperty({ type: [OrderResponseDto] })
  data!: OrderResponseDto[];

  @ApiProperty({ type: String, nullable: true })
  next_cursor!: string | null;
}

export class ForwardPaymentItemDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  digest!: string;

  @ApiProperty()
  ref!: string;

  @ApiProperty({ type: String, nullable: true })
  merchant_reference!: string | null;

  @ApiProperty()
  merchant_amount!: string;

  @ApiProperty()
  fee_amount!: string;
}

export class ForwardLedgerItemDto {
  @ApiProperty()
  network!: string;

  @ApiProperty()
  tx_hash!: string;

  @ApiProperty()
  asset!: string;

  @ApiProperty()
  destination!: string;

  @ApiProperty({ type: String, nullable: true })
  swept_by!: string | null;

  @ApiProperty()
  block_time!: string;

  @ApiProperty()
  gross_amount!: string;

  @ApiProperty()
  fee_amount!: string;

  @ApiProperty()
  net_amount!: string;

  @ApiProperty({ type: [ForwardPaymentItemDto] })
  payments!: ForwardPaymentItemDto[];
}

export class ForwardListResponseDto {
  @ApiProperty({ type: [ForwardLedgerItemDto] })
  data!: ForwardLedgerItemDto[];

  @ApiProperty({ type: String, nullable: true })
  next_cursor!: string | null;
}

export class ValidateDestinationRequestDto {
  @ApiProperty({ example: 'eip155:8453:0x1111111111111111111111111111111111111111' })
  destination!: string;

  @ApiProperty({ type: [String] })
  assets!: string[];
}

export class ResolutionRequestDto {
  @ApiProperty({ type: String, nullable: true, enum: ['marked_paid', 'refunded', 'ignored', null] })
  resolution!: 'marked_paid' | 'refunded' | 'ignored' | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  refund_tx_hash?: string | null;
}

export class CreateSessionRequestDto {
  @ApiProperty({ enum: [...BACKEND_FAMILIES] })
  family!: string;

  @ApiPropertyOptional()
  message?: string;

  @ApiPropertyOptional()
  nonce?: string;

  @ApiPropertyOptional()
  signed_message?: string;

  @ApiProperty()
  signature!: string;
}

export class CreateActionChallengeRequestDto {
  @ApiProperty()
  action!: string;

  @ApiProperty({ type: 'object', additionalProperties: true })
  params!: Record<string, unknown>;
}

export class CreateMerchantRequestDto {
  @ApiProperty()
  display_name!: string;
}

export class CreateApiKeyRequestDto {
  @ApiProperty()
  name!: string;

  @ApiProperty({ type: [String] })
  scopes!: string[];

  @ApiProperty()
  test_mode!: boolean;

  @ApiProperty()
  action_nonce!: string;

  @ApiProperty()
  action_signature!: string;
}

export class CreateWebhookEndpointRequestDto {
  @ApiProperty()
  url!: string;

  @ApiPropertyOptional({ type: [String], nullable: true })
  types?: string[] | null;

  @ApiPropertyOptional({ example: 2 })
  envelope_version?: number;

  @ApiProperty()
  action_nonce!: string;

  @ApiProperty()
  action_signature!: string;
}
