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
import {
  CHECKOUT,
  FORWARD,
  PAYMENT,
  PAYMENT_OWNER,
  PAYMENT_WARNING,
  TRANSFER,
} from './examples.dto.js';
import { ApiOpenEnum } from './open-enum.js';

export class ReceivedTotalsDto {
  @ApiProperty({
    example: PAYMENT.received.confirmed,
    description: 'The total of the confirmed transfers, in the smallest unit of `asset`.',
  })
  confirmed!: string;

  @ApiProperty({
    example: PAYMENT.received.pending,
    description:
      'The total of the transfers that are not confirmed yet, in the smallest unit of `asset`.',
  })
  pending!: string;
}

export class PayerTransferDto implements PayerTransferProjection {
  @ApiProperty({
    example: TRANSFER.network,
    description: 'The network that the money arrived on, as a CAIP-2 id.',
  })
  network!: string;

  @ApiProperty({
    example: TRANSFER.tx_hash,
    description: 'The hash of the transaction. On Solana it is the signature, on Sui the digest.',
  })
  tx_hash!: string;

  @ApiProperty({
    example: TRANSFER.source,
    description:
      'Which transfer of the transaction this is, because one transaction can hold several.',
  })
  source!: string;

  @ApiProperty({
    example: TRANSFER.asset,
    description: 'The asset that arrived, as a CAIP-19 id.',
  })
  asset!: string;

  @ApiProperty({
    example: TRANSFER.amount,
    description: 'The amount in the smallest unit of `asset`, as digits.',
  })
  amount!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: TRANSFER.from,
    description:
      'The account that sent the money, as a CAIP-10 account id. `null` if it is not known.',
  })
  from!: string | null;

  @ApiOpenEnum(['detected', 'confirmed', 'dropped'], {
    example: TRANSFER.status,
    description:
      '`detected`: on the network but not confirmed. `confirmed`: counted. `dropped`: the network undid it before it was confirmed.',
  })
  status!: string;

  @ApiProperty({
    example: TRANSFER.block_number,
    description:
      'The block that holds the transaction. On Solana it is the slot, on Sui the checkpoint.',
  })
  block_number!: string;

  @ApiProperty({ example: TRANSFER.block_time, description: 'The time of that block, in UTC.' })
  block_time!: string;

  @ApiOpenEnum(['expected', 'wrong_asset', 'wrong_network'], {
    example: TRANSFER.match,
    description:
      '`expected` if it is what the payment asked for, `wrong_asset` or `wrong_network` if not. Only `expected` transfers count towards the amount.',
  })
  match!: string;
}

export class PayerSettlementDto implements PayerSettlementProjection {
  @ApiProperty({
    example: FORWARD.network,
    description: 'The network of the transaction, as a CAIP-2 id.',
  })
  network!: string;

  @ApiProperty({
    example: FORWARD.tx_hash,
    description: 'The hash of the transaction. On Solana it is the signature, on Sui the digest.',
  })
  tx_hash!: string;

  @ApiProperty({
    example: FORWARD.asset,
    description: 'The asset, as a CAIP-19 id.',
  })
  asset!: string;

  @ApiProperty({
    example: FORWARD.merchant_amount,
    description:
      'How much reached your destination, in the smallest unit of `asset`. For `deferred` it is what the destination refused.',
  })
  merchant_amount!: string;

  @ApiProperty({
    example: FORWARD.fee_amount,
    description: 'The fee that the contract took for zkpay, in the smallest unit of `asset`.',
  })
  fee_amount!: string;

  @ApiOpenEnum(['swept', 'deferred'], {
    example: FORWARD.kind,
    description:
      '`swept`: the money was forwarded to your destination. `deferred`: the destination refused it, and it stays at the payment address.',
  })
  kind!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: FORWARD.swept_by,
    description:
      'The account that sent the transaction, as a CAIP-10 account id, which can be anyone. `null` if it is not known.',
  })
  swept_by!: string | null;

  @ApiProperty({
    example: FORWARD.block_time,
    description: 'The time of the block that holds the transaction, in UTC.',
  })
  block_time!: string;
}

export class PaymentOwnerBlockDto {
  @ApiProperty({
    type: String,
    nullable: true,
    example: PAYMENT_OWNER.reference_id,
    description: 'Your own label for the payment, such as an order number, or `null`.',
  })
  reference_id!: string | null;

  @ApiProperty({
    example: PAYMENT_OWNER.registered_via,
    description:
      'How the payment was created: `api_key:` and the prefix of the key, or `session:` and the wallet that was signed in.',
  })
  registered_via!: string;

  @ApiOpenEnum(PAYMENT_RESOLUTIONS, {
    type: String,
    nullable: true,
    example: PAYMENT_OWNER.resolution,
    description:
      'How you closed the payment by hand: `marked_paid` or `ignored`. `null` if you did not.',
  })
  resolution!: string | null;

  @ApiProperty({
    example: PAYMENT_OWNER.deliveries_url,
    description: 'The path that lists the events of the payment and their deliveries.',
  })
  deliveries_url!: string;
}

export class PayerPaymentDto implements PayerPaymentProjection {
  @ApiProperty({
    example: PAYMENT.id,
    description:
      'The payment id. It holds the terms of the payment: network, asset, amount, destination and price expiry.',
  })
  id!: string;

  @ApiProperty({
    example: PAYMENT.digest,
    description:
      'The Keccak-256 hash of the bytes in the payment id, as 64 hex digits without `0x`. The payment address is derived from it.',
  })
  digest!: string;

  @ApiProperty({
    example: PAYMENT.ref,
    description: 'A short code for the payment, for people to read out.',
  })
  ref!: string;

  @ApiProperty({
    example: PAYMENT.scheme,
    description: 'The contract version that the payment uses.',
  })
  scheme!: string;

  @ApiProperty({ example: PAYMENT.network, description: 'The network to pay on, as a CAIP-2 id.' })
  network!: string;

  @ApiProperty({
    example: PAYMENT.anchor,
    description:
      'The zkpay contract that the payment address is derived from, as a CAIP-10 account id.',
  })
  anchor!: string;

  @ApiProperty({
    example: PAYMENT.destination,
    description: 'Your wallet that the money is forwarded to, as a CAIP-10 account id.',
  })
  destination!: string;

  @ApiProperty({
    example: PAYMENT.deposit_address,
    description: 'The payment address, which your customer sends the money to.',
  })
  deposit_address!: string;

  @ApiProperty({
    example: PAYMENT.asset,
    description: 'The asset to pay with, as a CAIP-19 id.',
  })
  asset!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: PAYMENT.amount,
    description:
      'The asked amount in the smallest unit of `asset`, as digits. `null` if the payer chooses it.',
  })
  amount!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: PAYMENT.quote_expiry,
    description:
      'When the price stops being valid, in UTC. Money that arrives later still counts, but the payment becomes `paid_late`. `null` if the price does not expire.',
  })
  quote_expiry!: string | null;

  @ApiOpenEnum(PAYMENT_KINDS, {
    example: PAYMENT.kind,
    description:
      '`single`: a one-time payment for a fixed amount. `per_customer`: a payment channel, which can be paid many times.',
  })
  kind!: string;

  @ApiProperty({
    example: PAYMENT.livemode,
    description: '`true` on a mainnet, `false` on a testnet.',
  })
  livemode!: boolean;

  @ApiOpenEnum(PAYMENT_STATUSES, {
    example: PAYMENT.status,
    description:
      '`waiting`: nothing arrived. `seen`: money arrived but is not confirmed. `arrivals`: money is confirmed on a payment channel. `below_minimum`: less is confirmed than the least that is forwarded automatically. `partial`: less is confirmed than you asked for. `paid`: exactly `amount` is confirmed. `paid_within_tolerance`: a little less is confirmed, within `tolerance_bps`. `overpaid`: more than `amount` is confirmed. `paid_late`: it was paid after `quote_expiry`. `wrong_asset`, `wrong_network`: money arrived in another asset or on another network only. `held`: the destination refused the money, which stays at the payment address.',
  })
  status!: string;

  @ApiOpenEnum(AMOUNT_STATUSES, {
    example: PAYMENT.amount_status,
    description: 'What has arrived so far. It has the value of `status`, unless that is `held`.',
  })
  amount_status!: string;

  @ApiOpenEnum(SETTLEMENT_STATUSES, {
    example: PAYMENT.settlement_status,
    description:
      '`none`: nothing arrived, or the money waits to be forwarded. `pending`: a transaction that forwards it is on its way. `forwarded`: all confirmed money went to your destination. `held`: the destination refused the money.',
  })
  settlement_status!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: PAYMENT.destination_retired_at,
    description:
      'When you retired the destination, in UTC. `null` if you did not. The payment still pays that wallet.',
  })
  destination_retired_at!: string | null;

  @ApiProperty({
    example: PAYMENT.tolerance_bps,
    description: 'How much less than `amount` still counts as paid, in basis points: 100 is 1%.',
  })
  tolerance_bps!: number;

  @ApiProperty({ type: ReceivedTotalsDto })
  received!: ReceivedTotalsDto;

  @ApiProperty({
    type: [PayerTransferDto],
    description: 'The newest 20 transfers to the payment address, oldest first.',
  })
  transfers!: readonly PayerTransferDto[];

  @ApiProperty({
    type: [PayerSettlementDto],
    description:
      'The newest 20 forwards to your destination, oldest first, including those that it refused.',
  })
  settlements!: readonly PayerSettlementDto[];

  @ApiOpenEnum(PAYMENT_EXCEPTIONS, {
    type: [String],
    example: PAYMENT.exceptions,
    description:
      'What needs your attention. `below_minimum`: too little arrived to be forwarded automatically. `forward_failed`: forwarding failed several times. `held`: the destination refused the money. `late`: it was paid after `quote_expiry`. `overpaid`: more than `amount` arrived. `wrong_asset`, `wrong_network`: money arrived in another asset or on another network.',
  })
  exceptions!: readonly string[];

  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string' },
    example: PAYMENT.metadata,
    description:
      'The notes you added when you created the payment. Everyone who has the payment id can read them.',
  })
  metadata!: Record<string, string>;

  @ApiProperty({
    type: String,
    nullable: true,
    example: PAYMENT.redirect_url,
    description: 'Where the checkout page sends the payer after paying, or `null`.',
  })
  redirect_url!: string | null;

  @ApiProperty({
    example: PAYMENT.created_at,
    description: 'When the payment was created, in UTC.',
  })
  created_at!: string;

  @ApiProperty({
    example: PAYMENT.sequence,
    description:
      'A number that grows with every change. Of two copies, the one with the higher number is newer.',
  })
  sequence!: number;
}

export class PaymentWarningDto {
  @ApiOpenEnum(PAYMENT_WARNING_CODES, {
    example: PAYMENT_WARNING.code,
    description: 'What the warning is about, for your software to act on.',
  })
  code!: string;

  @ApiProperty({
    example: PAYMENT_WARNING.message,
    description: 'The warning, in a sentence for people. The wording can change.',
  })
  message!: string;
}

export class PaymentResponseDto extends PayerPaymentDto {
  @ApiProperty({
    example: CHECKOUT.checkout_url,
    description: 'The checkout page of the payment. Send your customer here.',
  })
  checkout_url!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: CHECKOUT.cancel_url,
    description: 'Where the checkout page sends a payer who goes back without paying, or `null`.',
  })
  cancel_url!: string | null;

  @ApiOpenEnum(['detected', 'confirmed'], {
    example: CHECKOUT.return_on,
    description:
      'When the checkout page lets the payer return to `redirect_url`: once the full amount is `detected` or once it is `confirmed`.',
  })
  return_on!: 'detected' | 'confirmed';

  @ApiProperty({
    example: CHECKOUT.auto_redirect_seconds,
    description:
      'How many seconds the checkout page then waits before it sends the payer to `redirect_url`, from 0 to 60. 0 turns the automatic redirect off.',
  })
  auto_redirect_seconds!: number;

  @ApiPropertyOptional({ type: PaymentOwnerBlockDto })
  owner?: PaymentOwnerBlockDto;

  @ApiPropertyOptional({
    type: [PaymentWarningDto],
    example: [],
    description:
      'Only in the answer to `POST /v2/payments`: what you should know about the payment. A warning never stops it.',
  })
  warnings?: readonly PaymentWarningDto[];
}

export class PaymentListResponseDto {
  @ApiProperty({ type: [PaymentResponseDto], description: 'Your payments, newest first.' })
  data!: readonly PaymentResponseDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'Send it as `cursor` to get the next page. `null` on the last page.',
  })
  next_cursor!: string | null;
}
