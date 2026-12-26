import { ApiProperty } from '#openapi-decorators';
import { PaymentResponseDto } from './payments.dto.js';

export class ExportedPaymentDto extends PaymentResponseDto {
  @ApiProperty({
    type: String,
    nullable: true,
    example: 'USDC',
    description: '`null` for a token that zkpay does not list',
  })
  asset_symbol!: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 6,
    description: 'How many of the last digits of an amount are decimals',
  })
  asset_decimals!: number | null;

  @ApiProperty({ example: '9950000', description: 'All that you got of the asset of the payment' })
  merchant_amount!: string;

  @ApiProperty({ example: '50000', description: 'All fees for it' })
  fee_amount!: string;

  @ApiProperty({ type: String, nullable: true, example: '2025-12-31T10:22:07Z' })
  paid_at!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '2025-12-31T10:23:00Z',
    description: 'When the newest forward was made',
  })
  forwarded_at!: string | null;
}

export class ExportedPaymentListDto {
  @ApiProperty({ type: [ExportedPaymentDto] })
  data!: readonly ExportedPaymentDto[];
}
