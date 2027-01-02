import { ApiProperty } from '#openapi-decorators';
import { CHANNEL, DESTINATION, SIGNED_CHANGE, SIGNED_IN_ACCOUNT } from './examples.dto.js';
import { ApiOpenEnum } from './open-enum.js';
import { DestinationChangeItemDto } from './webhooks.dto.js';

export class DestinationDto {
  @ApiProperty({ example: DESTINATION.id, description: 'The id of the destination.' })
  id!: string;

  @ApiProperty({
    example: 'eip155',
    description: 'The network family, such as `eip155` for EVM networks, `solana` or `sui`.',
  })
  family!: string;

  @ApiProperty({
    example: DESTINATION.network,
    description: 'The network that this destination receives payments on, as a CAIP-2 id.',
  })
  network!: string;

  @ApiProperty({
    example: DESTINATION.livemode,
    description: '`true` for a mainnet destination, `false` for a testnet destination.',
  })
  livemode!: boolean;

  @ApiProperty({
    example: DESTINATION.destination,
    description: 'Your wallet for this network, as a CAIP-10 account id.',
  })
  destination!: string;

  @ApiOpenEnum(['active', 'replaced', 'retired'], {
    example: 'active',
    description:
      '`active`: new payments on this network can go to it. `replaced`: another wallet took its place on this network. `retired`: you retired it on this network. Payments that already pay the wallet keep paying it in every case.',
  })
  status!: string;

  @ApiProperty({
    example: SIGNED_CHANGE.signature,
    description: "The owner wallet's signature of `signed_text`.",
  })
  owner_signature!: string;

  @ApiProperty({
    example: SIGNED_CHANGE.text,
    description:
      'The text that the owner wallet signed, so that you can check the signature yourself.',
  })
  signed_text!: string;

  @ApiProperty({
    example: SIGNED_IN_ACCOUNT,
    description: 'The wallet that signed the text, as a CAIP-10 account id.',
  })
  signed_by!: string;

  @ApiProperty({
    example: DESTINATION.created_at,
    description: 'When the destination was first added, in UTC.',
  })
  created_at!: string;

  @ApiProperty({
    example: DESTINATION.created_at,
    description: 'When the destination last changed, in UTC.',
  })
  updated_at!: string;
}

export class DestinationListDto {
  @ApiProperty({ type: [DestinationDto], description: 'Your destinations, newest first.' })
  data!: DestinationDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'Always `null`, because this list has one page.',
  })
  next_cursor!: string | null;
}

export class DestinationChangeListDto {
  @ApiProperty({ type: [DestinationChangeItemDto], description: 'The changes, newest first.' })
  data!: DestinationChangeItemDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'Send it as `cursor` to get the next page. `null` on the last page.',
  })
  next_cursor!: string | null;
}

export class PinnedDestinationDto {
  @ApiProperty({ example: DESTINATION.id, description: 'The id of the destination.' })
  id!: string;

  @ApiProperty({
    example: 'eip155',
    description: 'The network family, such as `eip155` for EVM networks, `solana` or `sui`.',
  })
  family!: string;

  @ApiProperty({
    example: DESTINATION.network,
    description: 'The network that this destination receives payments on, as a CAIP-2 id.',
  })
  network!: string;

  @ApiProperty({
    example: DESTINATION.livemode,
    description: '`true` for a mainnet destination, `false` for a testnet destination.',
  })
  livemode!: boolean;

  @ApiProperty({
    example: DESTINATION.destination,
    description: 'Your wallet for this network, as a CAIP-10 account id.',
  })
  destination!: string;

  @ApiProperty({ example: 'active', description: 'Always `active`, so new payments can go to it.' })
  status!: string;

  @ApiProperty({
    example: DESTINATION.change_id,
    description: 'The id of this change in `GET /v2/destinations/changes`.',
  })
  change_id!: string;

  @ApiProperty({
    example: DESTINATION.created_at,
    description: 'When the destination was first added, in UTC.',
  })
  created_at!: string;
}

export class PinnedDestinationListDto {
  @ApiProperty({
    type: [PinnedDestinationDto],
    description: 'The destinations that were added or updated.',
  })
  data!: PinnedDestinationDto[];
}

export class ChannelPaymentDto {
  @ApiProperty({ example: CHANNEL.id, description: 'The payment id.' })
  id!: string;

  @ApiProperty({
    example: CHANNEL.ref,
    description: 'The short code of the payment, for people to read out.',
  })
  ref!: string;

  @ApiProperty({ example: 'per_customer', description: 'Always `per_customer`.' })
  kind!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: CHANNEL.reference_id,
    description: 'Your own label for the payment, or `null`.',
  })
  reference_id!: string | null;

  @ApiProperty({
    example: CHANNEL.created_at,
    description: 'When the payment was created, in UTC.',
  })
  created_at!: string;
}

export class ChannelPaymentsDto {
  @ApiProperty({
    example: 1,
    description: 'How many payment channels there are. `data` has at most 100 of them.',
  })
  total!: number;

  @ApiProperty({
    type: [ChannelPaymentDto],
    description: 'The newest payment channels, newest first.',
  })
  data!: ChannelPaymentDto[];
}

export class RetiredDestinationDto {
  @ApiProperty({ example: DESTINATION.id, description: 'The id of the destination.' })
  id!: string;

  @ApiProperty({
    example: 'eip155',
    description: 'The network family, such as `eip155` for EVM networks, `solana` or `sui`.',
  })
  family!: string;

  @ApiProperty({
    example: DESTINATION.network,
    description: 'The network that this destination was retired on, as a CAIP-2 id.',
  })
  network!: string;

  @ApiProperty({
    example: DESTINATION.livemode,
    description: '`true` for a mainnet destination, `false` for a testnet destination.',
  })
  livemode!: boolean;

  @ApiProperty({
    example: DESTINATION.destination,
    description: 'The wallet you retired, as a CAIP-10 account id.',
  })
  destination!: string;

  @ApiProperty({ example: 'retired', description: 'Always `retired`.' })
  status!: string;

  @ApiProperty({
    example: DESTINATION.retired_at,
    description: 'When you retired the destination, in UTC.',
  })
  retired_at!: string;

  @ApiProperty({
    example: DESTINATION.retire_change_id,
    description: 'The id of this change in `GET /v2/destinations/changes`.',
  })
  change_id!: string;

  @ApiProperty({
    type: ChannelPaymentsDto,
    description:
      'Your payment channels on this network that still pay this wallet. A payment id can never change its destination, so replace these wherever you show them.',
  })
  channel_payments!: ChannelPaymentsDto;
}
