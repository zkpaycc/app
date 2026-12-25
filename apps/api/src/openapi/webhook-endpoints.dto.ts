import { ApiProperty } from '#openapi-decorators';

const UUID_EXAMPLE = '9e7d4a52-1c3b-4f0e-8d2a-5b6c7d8e9f01';
const TIME_EXAMPLE = '2026-12-18T14:00:00Z';

export class WebhookEndpointDto {
  @ApiProperty({ example: UUID_EXAMPLE })
  id!: string;

  @ApiProperty({ example: 'https://shop.example/webhooks/zkpay' })
  url!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'The new URL, until it has answered a ping. Your events still go to `url`',
  })
  pending_url!: string | null;

  @ApiProperty({ example: 2, description: 'The version of the body that it gets' })
  envelope_version!: number;

  @ApiProperty({
    example: 'active',
    description:
      '`verifying` until its URL has answered a ping, then `active`. `failing` when nothing got through for 24 hours, and `disabled` after 7 days. A `verifying` or `disabled` one gets no events',
  })
  status!: string;

  @ApiProperty({
    type: [String],
    nullable: true,
    example: ['payment.confirmed'],
    description: 'The events that it gets, or `null` for all of them',
  })
  types!: string[] | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'When the failures began. `null` once something got through',
  })
  failing_since!: string | null;

  @ApiProperty({ type: String, nullable: true, example: null })
  disabled_at!: string | null;

  @ApiProperty({ example: TIME_EXAMPLE })
  created_at!: string;

  @ApiProperty({ example: TIME_EXAMPLE })
  updated_at!: string;
}

export class WebhookEndpointListDto {
  @ApiProperty({ type: [WebhookEndpointDto], description: 'Newest first' })
  data!: WebhookEndpointDto[];

  @ApiProperty({ type: String, nullable: true, description: 'Always null, this list has one page' })
  next_cursor!: string | null;
}

export class TestPingDto {
  @ApiProperty({ example: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD' })
  event_id!: string;

  @ApiProperty({ example: UUID_EXAMPLE })
  endpoint_id!: string;

  @ApiProperty({ example: 'queued', description: 'Read the event to see what came of it' })
  status!: string;
}
