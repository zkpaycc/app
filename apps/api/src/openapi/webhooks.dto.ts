import {
  KNOWN_EVENT_TYPES,
  type DestinationChangeData,
  type PaymentEventData,
  type WebhookPingData,
} from '@app/domain';
import { ApiProperty, ApiPropertyOptional } from '#openapi-decorators';
import {
  ACCOUNT,
  DESTINATION,
  EVENT,
  PING,
  SIGNED_IN_ACCOUNT,
  WEBHOOK_ENDPOINT,
} from './examples.dto.js';
import { ApiOpenEnum } from './open-enum.js';
import { PayerPaymentDto, PayerSettlementDto, PayerTransferDto } from './payments.dto.js';

export class PaymentEventDataDto implements PaymentEventData {
  @ApiProperty({ type: PayerPaymentDto })
  payment!: PayerPaymentDto;

  @ApiPropertyOptional({ type: PayerTransferDto })
  transfer?: PayerTransferDto;

  @ApiPropertyOptional({ type: PayerSettlementDto })
  settlement?: PayerSettlementDto;
}

export class DestinationChangeItemDto {
  @ApiProperty({
    example: DESTINATION.change_id,
    description: 'The id of the change.',
  })
  id!: string;

  @ApiOpenEnum(['add', 'change', 'retire'], {
    example: 'add',
    description:
      '`add`: the first active wallet on this network. `change`: a wallet that takes the place of another on this network. `retire`: a wallet that takes no more new payments on this network.',
  })
  action!: 'add' | 'change' | 'retire';

  @ApiProperty({
    example: 'eip155',
    description: 'The network family, such as `eip155` for EVM networks, `solana` or `sui`.',
  })
  family!: string;

  @ApiProperty({
    example: DESTINATION.network,
    description: 'The network that changed, as a CAIP-2 id.',
  })
  network!: string;

  @ApiProperty({
    example: DESTINATION.livemode,
    description: '`true` for a mainnet destination change, `false` for a testnet destination change.',
  })
  livemode!: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description:
      'The wallet that was replaced or retired, as a CAIP-10 account id. `null` for `add`.',
  })
  old!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: DESTINATION.destination,
    description:
      'The wallet that new payments go to, as a CAIP-10 account id. `null` for `retire`.',
  })
  new!: string | null;

  @ApiProperty({
    example: SIGNED_IN_ACCOUNT,
    description: 'The owner wallet that signed the change, as a CAIP-10 account id.',
  })
  signed_by!: string;

  @ApiProperty({
    example: DESTINATION.created_at,
    description: 'When the change took effect, in UTC.',
  })
  applied_at!: string;
}

export class DestinationChangeEventDataDto implements DestinationChangeData {
  @ApiProperty({
    example: ACCOUNT.id,
    description: 'The id of your account.',
  })
  merchant_id!: string;

  @ApiProperty({ type: DestinationChangeItemDto })
  change!: DestinationChangeItemDto;
}

export class WebhookPingEventDataDto implements WebhookPingData {
  @ApiProperty({
    example: ACCOUNT.id,
    description: 'The id of your account.',
  })
  merchant_id!: string;

  @ApiProperty({
    example: WEBHOOK_ENDPOINT.id,
    description: 'The id of the endpoint that the ping tests.',
  })
  endpoint_id!: string;
}

export class PaymentWebhookEnvelopeDto {
  @ApiProperty({ example: 'event', description: 'Always `event`.' })
  object!: 'event';

  @ApiProperty({
    example: EVENT.id,
    description:
      'The id of the event, also in the `webhook-id` header. It stays the same when the event is sent again, so use it to skip duplicates.',
  })
  id!: string;

  @ApiOpenEnum(
    KNOWN_EVENT_TYPES.filter((type) => type.startsWith('payment.')),
    { example: EVENT.type, description: 'What happened.' },
  )
  type!: string;

  @ApiProperty({ example: 2, description: 'The version of the event body.' })
  version!: number;

  @ApiProperty({
    example: EVENT.created_at,
    description: 'When the event was created, in UTC.',
  })
  created_at!: string;

  @ApiProperty({ type: PaymentEventDataDto })
  data!: PaymentEventDataDto;
}

export class DestinationChangedWebhookEnvelopeDto {
  @ApiProperty({ example: 'event', description: 'Always `event`.' })
  object!: 'event';

  @ApiProperty({
    example: DESTINATION.event_id,
    description:
      'The id of the event, also in the `webhook-id` header. It stays the same when the event is sent again, so use it to skip duplicates.',
  })
  id!: string;

  @ApiProperty({ example: 'destination.changed', description: 'Always `destination.changed`.' })
  type!: 'destination.changed';

  @ApiProperty({ example: 2, description: 'The version of the event body.' })
  version!: number;

  @ApiProperty({
    example: DESTINATION.created_at,
    description: 'When the event was created, in UTC.',
  })
  created_at!: string;

  @ApiProperty({ type: DestinationChangeEventDataDto })
  data!: DestinationChangeEventDataDto;
}

export class WebhookPingEnvelopeDto {
  @ApiProperty({ example: 'event', description: 'Always `event`.' })
  object!: 'event';

  @ApiProperty({
    example: PING.id,
    description:
      'The id of the event, also in the `webhook-id` header. It stays the same when the event is sent again, so use it to skip duplicates.',
  })
  id!: string;

  @ApiProperty({ example: 'webhook.ping', description: 'Always `webhook.ping`.' })
  type!: 'webhook.ping';

  @ApiProperty({ example: 2, description: 'The version of the event body.' })
  version!: number;

  @ApiProperty({
    example: PING.created_at,
    description: 'When the event was created, in UTC.',
  })
  created_at!: string;

  @ApiProperty({ type: WebhookPingEventDataDto })
  data!: WebhookPingEventDataDto;
}
