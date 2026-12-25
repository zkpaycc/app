import { ApiProperty } from '#openapi-decorators';
import { DestinationChangeItemDto } from './webhooks.dto.js';

const WALLET_EXAMPLE = 'eip155:1:0x52908400098527886E0F7030069857D2E4169EE7';
const UUID_EXAMPLE = '0b6f7c1e-3a2d-4e5f-8a9b-1c2d3e4f5a6b';

export class DestinationDto {
  @ApiProperty({ example: UUID_EXAMPLE })
  id!: string;

  @ApiProperty({ example: 'eip155' })
  family!: string;

  @ApiProperty({
    example: WALLET_EXAMPLE,
    description: 'Your wallet, as a CAIP-10 id. It is paid on every network of its family',
  })
  destination!: string;

  @ApiProperty({
    example: 'active',
    description: '`active`, `replaced` or `retired`. New payments can only go to `active` ones',
  })
  status!: string;

  @ApiProperty({ description: "The owner wallet's signature of `signed_text`" })
  owner_signature!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'What the owner signed, so that you can check it without trusting zkpay',
  })
  signed_text!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'The wallet that signed it' })
  signed_by!: string | null;

  @ApiProperty({ example: '2026-12-18T14:00:00Z' })
  created_at!: string;

  @ApiProperty({ example: '2026-12-18T14:00:00Z' })
  updated_at!: string;
}

export class DestinationListDto {
  @ApiProperty({ type: [DestinationDto], description: 'Newest first' })
  data!: DestinationDto[];

  @ApiProperty({ type: String, nullable: true, description: 'Always null, this list has one page' })
  next_cursor!: string | null;
}

export class DestinationChangeListDto {
  @ApiProperty({ type: [DestinationChangeItemDto], description: 'Newest first' })
  data!: DestinationChangeItemDto[];

  @ApiProperty({ type: String, nullable: true, description: 'Always null, this list has one page' })
  next_cursor!: string | null;
}

export class PinnedDestinationDto {
  @ApiProperty({ example: UUID_EXAMPLE })
  id!: string;

  @ApiProperty({ example: 'eip155' })
  family!: string;

  @ApiProperty({ example: WALLET_EXAMPLE })
  destination!: string;

  @ApiProperty({ example: 'active' })
  status!: string;

  @ApiProperty({ description: 'The entry in `GET /v2/destinations/changes`' })
  change_id!: string;

  @ApiProperty({ example: '2026-12-18T14:00:00Z' })
  created_at!: string;
}

export class ReusablePaymentDto {
  @ApiProperty({ example: 'zkpay1...' })
  id!: string;

  @ApiProperty({ example: '7W301-Z651K' })
  ref!: string;

  @ApiProperty({ example: 'reusable' })
  kind!: string;

  @ApiProperty({ type: String, nullable: true, example: 'Counter 1' })
  reference_id!: string | null;

  @ApiProperty({ example: '2026-12-18T14:00:00Z' })
  created_at!: string;
}

export class ReusablePaymentsDto {
  @ApiProperty({ example: 1, description: 'How many there are. `data` has at most the newest 100' })
  total!: number;

  @ApiProperty({ type: [ReusablePaymentDto], description: 'Newest first' })
  data!: ReusablePaymentDto[];
}

export class RetiredDestinationDto {
  @ApiProperty({ example: UUID_EXAMPLE })
  id!: string;

  @ApiProperty({ example: 'eip155' })
  family!: string;

  @ApiProperty({ example: WALLET_EXAMPLE })
  destination!: string;

  @ApiProperty({ example: 'retired' })
  status!: string;

  @ApiProperty({ example: '2026-12-18T14:00:00Z' })
  retired_at!: string;

  @ApiProperty({ description: 'The entry in `GET /v2/destinations/changes`' })
  change_id!: string;

  @ApiProperty({
    type: ReusablePaymentsDto,
    description:
      'Links and stickers that still send money to this wallet, because they can be paid many times. Take them down or replace them',
  })
  reusable_payments!: ReusablePaymentsDto;
}
