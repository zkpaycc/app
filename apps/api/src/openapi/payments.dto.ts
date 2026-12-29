import {
  AMOUNT_STATUSES,
  PAYMENT_EXCEPTIONS,
  PAYMENT_KINDS,
  PAYMENT_RESOLUTIONS,
  PAYMENT_STATUSES,
  SETTLEMENT_STATUSES,
  type PayerPaymentProjection,
  type PayerSettlementProjection,
  type PayerTransferProjection,
} from '@app/domain';
import { ApiProperty, ApiPropertyOptional } from '#openapi-decorators';
import { PAYMENT_WARNING_CODES } from '../payments/warnings.js';
import { ApiOpenEnum } from './open-enum.js';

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

  @ApiOpenEnum(PAYMENT_RESOLUTIONS, { type: String, nullable: true, example: null })
  resolution!: string | null;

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

  @ApiOpenEnum(PAYMENT_KINDS, { example: 'single' })
  kind!: string;

  @ApiProperty({ example: false })
  livemode!: boolean;

  @ApiOpenEnum(PAYMENT_STATUSES, { example: 'paid' })
  status!: string;

  @ApiOpenEnum(AMOUNT_STATUSES, { example: 'paid' })
  amount_status!: string;

  @ApiOpenEnum(SETTLEMENT_STATUSES, { example: 'forwarded' })
  settlement_status!: string;

  @ApiProperty({ type: String, nullable: true })
  destination_retired_at!: string | null;

  @ApiProperty({ example: 0 })
  tolerance_bps!: number;

  @ApiProperty({ type: ReceivedTotalsDto })
  received!: ReceivedTotalsDto;

  @ApiProperty({ type: [PayerTransferDto], description: 'The newest 20, oldest first' })
  transfers!: readonly PayerTransferDto[];

  @ApiProperty({ type: [PayerSettlementDto], description: 'The newest 20, oldest first' })
  settlements!: readonly PayerSettlementDto[];

  @ApiOpenEnum(PAYMENT_EXCEPTIONS, { type: [String], example: [] })
  exceptions!: readonly string[];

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
  @ApiOpenEnum(PAYMENT_WARNING_CODES, { example: 'below_sweep_threshold' })
  code!: string;

  @ApiProperty()
  message!: string;
}

export class PaymentResponseDto extends PayerPaymentDto {
  @ApiProperty({ example: 'https://pay.zkpay.cc/p/zkpay1...', description: 'Send your customer here' })
  checkout_url!: string;

  @ApiProperty({ type: String, nullable: true, example: 'https://shop.example/cart' })
  cancel_url!: string | null;

  @ApiProperty({ enum: ['detected', 'confirmed'], example: 'confirmed' })
  return_on!: 'detected' | 'confirmed';

  @ApiProperty({ example: 5 })
  auto_redirect_seconds!: number;

  @ApiPropertyOptional({ type: PaymentOwnerBlockDto })
  owner?: PaymentOwnerBlockDto;

  @ApiPropertyOptional({
    type: [PaymentWarningDto],
    description: 'Only in the answer to `POST /v2/payments`: what you should know. None of it stops the payment',
  })
  warnings?: readonly PaymentWarningDto[];
}

export class PaymentListResponseDto {
  @ApiProperty({ type: [PaymentResponseDto] })
  data!: readonly PaymentResponseDto[];

  @ApiProperty({ type: String, nullable: true })
  next_cursor!: string | null;
}
