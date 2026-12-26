import { ApiProperty, ApiPropertyOptional } from '#openapi-decorators';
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
  @ApiProperty({ example: '10000000' })
  confirmed!: string;

  @ApiProperty({ example: '0' })
  pending!: string;
}

export class PayerTransferDto implements PayerTransferProjection {
  @ApiProperty({ example: 'eip155:84532' })
  network!: string;

  @ApiProperty({ example: '0x5e1d3a76fbf824220eafc8c79ad578ad2b67d01b0c2425e2ac88d8e1ab5e6e2c' })
  tx_hash!: string;

  @ApiProperty({ example: 'log:12' })
  source!: string;

  @ApiProperty({ example: 'eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e' })
  asset!: string;

  @ApiProperty({ example: '10000000' })
  amount!: string;

  @ApiProperty({ type: String, nullable: true, example: 'eip155:84532:0x2222222222222222222222222222222222222222' })
  from!: string | null;

  @ApiProperty({ example: 'confirmed' })
  status!: string;

  @ApiProperty({ example: '40211455' })
  block_number!: string;

  @ApiProperty({ example: '2025-12-31T10:22:07Z' })
  block_time!: string;

  @ApiProperty({ example: 'expected' })
  match!: string;
}

export class PayerSettlementDto implements PayerSettlementProjection {
  @ApiProperty({ example: 'eip155:84532' })
  network!: string;

  @ApiProperty({ example: '0x91c7d2f04b8e6a35c1d9e07f2a4b6c8d0e1f3a5b7c9d1e2f4a6b8c0d2e4f6a81' })
  tx_hash!: string;

  @ApiProperty({ example: 'eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e' })
  asset!: string;

  @ApiProperty({ example: '9950000' })
  merchant_amount!: string;

  @ApiProperty({ example: '50000' })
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
  reference_id!: string | null;

  @ApiProperty({ example: 'api_key:Ab3dE6gH' })
  registered_via!: string;

  @ApiProperty({ type: String, nullable: true, example: null })
  resolution!: string | null;

  @ApiProperty({ type: String, nullable: true, example: null })
  refund_tx_hash!: string | null;

  @ApiProperty({ example: '/v2/events?payment=zkpay1...' })
  deliveries_url!: string;
}

export class PayerPaymentDto implements PayerPaymentProjection {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  digest!: string;

  @ApiProperty({ example: '7W301-Z651K' })
  ref!: string;

  @ApiProperty({ example: 'eip155/1' })
  scheme!: string;

  @ApiProperty({ example: 'eip155:84532' })
  network!: string;

  @ApiProperty()
  anchor!: string;

  @ApiProperty({ example: '0x1111111111111111111111111111111111111111' })
  destination!: string;

  @ApiProperty()
  deposit_address!: string;

  @ApiProperty({ example: 'eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e' })
  asset!: string;

  @ApiProperty({ type: String, nullable: true, example: '10000000' })
  amount!: string | null;

  @ApiProperty({ type: String, nullable: true })
  quote_expiry!: string | null;

  @ApiProperty({ example: 'single' })
  kind!: string;

  @ApiProperty({ example: false })
  livemode!: boolean;

  @ApiProperty({ example: 'paid' })
  status!: string;

  @ApiProperty({ example: 'paid' })
  amount_status!: string;

  @ApiProperty({ example: 'forwarded' })
  settlement_status!: string;

  @ApiProperty({ type: String, nullable: true })
  destination_retired_at!: string | null;

  @ApiProperty({ example: 0 })
  tolerance_bps!: number;

  @ApiProperty({ type: ReceivedTotalsDto })
  received!: ReceivedTotalsDto;

  @ApiProperty({ type: [PayerTransferDto], description: 'The newest 20, oldest first' })
  transfers!: PayerTransferDto[];

  @ApiProperty({ type: [PayerSettlementDto], description: 'The newest 20, oldest first' })
  settlements!: PayerSettlementDto[];

  @ApiProperty({ type: [String] })
  exceptions!: string[];

  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' } })
  metadata!: Record<string, string>;

  @ApiProperty({ type: String, nullable: true })
  redirect_url!: string | null;

  @ApiProperty()
  created_at!: string;

  @ApiProperty({
    example: 3,
    description: 'Grows with every change. Of two copies, the one with the higher number is newer',
  })
  sequence!: number;
}

export class PaymentWarningDto {
  @ApiProperty({ example: 'below_sweep_threshold' })
  code!: string;

  @ApiProperty()
  message!: string;
}

export class PaymentResponseDto extends PayerPaymentDto {
  @ApiProperty({ example: 'https://pay.zkpay.cc/p/zkpay1...', description: 'Send your customer here' })
  checkout_url!: string;

  @ApiPropertyOptional({ type: PaymentOwnerBlockDto })
  owner?: PaymentOwnerBlockDto;

  @ApiPropertyOptional({ type: [PaymentWarningDto], description: 'Only on a new payment' })
  warnings?: PaymentWarningDto[];
}

export class PaymentEventDataDto implements PaymentEventData {
  @ApiProperty({ type: PayerPaymentDto })
  payment!: PayerPaymentDto;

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
  @ApiPropertyOptional({
    description:
      'An id you created yourself, as the SDK does. It already holds network, asset, amount, destination and quote_expiry, so send it without them',
  })
  id?: string;

  @ApiPropertyOptional({
    description: 'A network name, or the CAIP-2 id that payments return. Required without id',
    example: 'base-sepolia',
  })
  network?: string;

  @ApiPropertyOptional({
    description: 'A symbol, or the CAIP-19 id that payments return. Required without id',
    example: 'USDC',
  })
  asset?: string;

  @ApiPropertyOptional({
    description:
      "Digits in the asset's smallest unit, never converted. 10 USDC is 10000000 on Base (6 decimals) and 10000000000000000000 on BNB Smart Chain (18 decimals). Leave it out to accept any amount",
    example: '10000000',
    pattern: '^[1-9][0-9]*$',
  })
  amount?: string;

  @ApiPropertyOptional({
    description:
      'The wallet that receives the money. Required without id if you have no account. With an account it has to be a wallet you signed for in the dashboard, and you can leave it out if you have only one for the network',
  })
  destination?: string;

  @ApiPropertyOptional({
    description: 'When the price stops being valid, in UTC',
    example: '2027-01-31T12:00:00Z',
  })
  quote_expiry?: string;

  @ApiPropertyOptional({
    description: 'Only with id: the payment address that your own code worked out for it. If ours is different, the payment is refused',
  })
  deposit_address?: string;

  @ApiPropertyOptional({
    description:
      '`single` is paid once and needs an amount. `reusable` and `per_customer` can be paid many times. Left out, it is `single` with an amount and `reusable` without one',
    example: 'single',
  })
  kind?: string;

  @ApiPropertyOptional({
    description:
      'Notes of your own, as text values. Everyone who has the payment id can read them, your customer included, so leave out personal data',
    type: 'object',
    additionalProperties: { type: 'string' },
  })
  metadata?: Record<string, string>;

  @ApiPropertyOptional({
    description: 'Your own label, such as an order number. Only you can see it, and it is kept only for payments that belong to an account',
  })
  reference_id?: string;

  @ApiPropertyOptional({ description: 'An https address. Once the payment is paid, the pay page links back to it' })
  redirect_url?: string;

  @ApiPropertyOptional({
    description: 'Where the events of this payment go if you have no account. With an account, add a webhook endpoint instead',
  })
  webhook_url?: string;
}

export class PaymentListResponseDto {
  @ApiProperty({ type: [PaymentResponseDto] })
  data!: PaymentResponseDto[];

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
  reference_id!: string | null;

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

export class ResolutionRequestDto {
  @ApiProperty({
    description: 'null takes an earlier note back',
    type: String,
    nullable: true,
    enum: ['marked_paid', 'refunded', 'ignored', null],
  })
  resolution!: 'marked_paid' | 'refunded' | 'ignored' | null;

  @ApiPropertyOptional({
    description: 'The transaction that paid the customer back. Kept only with `refunded`',
    type: String,
    nullable: true,
  })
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
