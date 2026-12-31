import { ApiProperty } from '#openapi-decorators';
import { FORWARD, TRANSFER } from './examples.dto.js';
import { PaymentResponseDto } from './payments.dto.js';

export class ExportedPaymentDto extends PaymentResponseDto {
  @ApiProperty({
    type: String,
    nullable: true,
    example: 'USDC',
    description: 'The symbol of the asset, or `null` if zkpay does not list it.',
  })
  asset_symbol!: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 6,
    description:
      'How many decimals the asset has. With 6, an amount of `10000000` is 10. `null` if zkpay does not list the asset.',
  })
  asset_decimals!: number | null;

  @ApiProperty({
    example: FORWARD.merchant_amount,
    description:
      'How much of `asset` was forwarded to your destination so far, in its smallest unit.',
  })
  merchant_amount!: string;

  @ApiProperty({
    example: FORWARD.fee_amount,
    description:
      'The fees that the contract took for zkpay on those forwards, in the smallest unit of `asset`.',
  })
  fee_amount!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: TRANSFER.block_time,
    description:
      'When the transfer that completed the payment was made, in UTC. `null` until the payment is paid, and always for a payment channel.',
  })
  paid_at!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: FORWARD.block_time,
    description: 'When money was last forwarded, in UTC. `null` if none was forwarded yet.',
  })
  forwarded_at!: string | null;
}

export class ExportedPaymentListDto {
  @ApiProperty({ type: [ExportedPaymentDto], description: 'Your payments, newest first.' })
  data!: readonly ExportedPaymentDto[];
}
