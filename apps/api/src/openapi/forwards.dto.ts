import { ApiProperty } from '#openapi-decorators';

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
  payments!: readonly ForwardPaymentItemDto[];
}

export class ForwardListResponseDto {
  @ApiProperty({ type: [ForwardLedgerItemDto] })
  data!: readonly ForwardLedgerItemDto[];

  @ApiProperty({ type: String, nullable: true })
  next_cursor!: string | null;
}
