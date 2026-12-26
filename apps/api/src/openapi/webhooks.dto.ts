import {
  KNOWN_EVENT_TYPES,
  type DestinationChangeData,
  type PaymentEventData,
  type WebhookPingData,
} from '@app/domain';
import { ApiProperty, ApiPropertyOptional } from '#openapi-decorators';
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

  @ApiOpenEnum(KNOWN_EVENT_TYPES, { example: 'payment.confirmed' })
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
