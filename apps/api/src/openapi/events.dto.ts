import { LOGGED_ATTEMPTS } from '@app/db';
import { ApiProperty } from '#openapi-decorators';

const EVENT_EXAMPLE = 'evt_01KDSYWEJRNZNVM0JSY01JJQXD';
const ENDPOINT_EXAMPLE = '9e7d4a52-1c3b-4f0e-8d2a-5b6c7d8e9f01';
const DELIVERY_EXAMPLE = `${EVENT_EXAMPLE}:${ENDPOINT_EXAMPLE}`;

export class EventDeliveryDto {
  @ApiProperty({ example: DELIVERY_EXAMPLE })
  id!: string;

  @ApiProperty({ example: ENDPOINT_EXAMPLE })
  endpoint_id!: string;

  @ApiProperty({ example: 2, description: 'The version of the body that the endpoint gets' })
  envelope_version!: number;

  @ApiProperty({
    example: 'delivered',
    description:
      '`pending` until an attempt has ended, `retrying` between attempts, and `delivered` or `failed` at the end',
  })
  status!: string;

  @ApiProperty({ example: 1, description: 'Also counts those from before you sent it again' })
  attempt_count!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 204,
    description: 'What your server answered last. `null` when it did not answer',
  })
  last_status_code!: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'Why the last attempt failed, such as `http_500` or `timeout`',
  })
  last_error!: string | null;
}

export class EventDto {
  @ApiProperty({ example: EVENT_EXAMPLE })
  id!: string;

  @ApiProperty({ example: 'payment.confirmed' })
  type!: string;

  @ApiProperty({ example: '2025-12-31T10:22:31Z' })
  created_at!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'zkpay1...',
    description: 'The id of its payment. `null` when the event is not about a payment',
  })
  payment!: string | null;

  @ApiProperty({ type: [EventDeliveryDto], description: 'One for each endpoint that it goes to' })
  deliveries!: EventDeliveryDto[];
}

export class EventListDto {
  @ApiProperty({ type: [EventDto], description: 'Newest first' })
  data!: EventDto[];

  @ApiProperty({ type: String, nullable: true })
  next_cursor!: string | null;
}

export class DeliveryAttemptDto {
  @ApiProperty({ example: 1 })
  attempt!: number;

  @ApiProperty({ example: '2025-12-31T10:22:32Z' })
  at!: string;

  @ApiProperty({ type: Number, nullable: true, example: 204 })
  status_code!: number | null;

  @ApiProperty({ example: 312 })
  duration_ms!: number;

  @ApiProperty({ type: String, nullable: true, example: null })
  error!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    description: 'The zkpay key that signed it',
  })
  signer_address!: string | null;
}

export class DetailedDeliveryDto extends EventDeliveryDto {
  @ApiProperty({
    type: [DeliveryAttemptDto],
    description: `The last ${String(LOGGED_ATTEMPTS)}, oldest first`,
  })
  attempts!: DeliveryAttemptDto[];
}

export class EventDetailDto extends EventDto {
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string' },
    example: { 2: `{"object":"event","id":"${EVENT_EXAMPLE}",...}` },
    description: 'The exact bytes that we sign and send, by envelope version',
  })
  bodies!: Record<string, string>;

  @ApiProperty({ type: [DetailedDeliveryDto] })
  declare deliveries: DetailedDeliveryDto[];
}

export class ResentEventDto {
  @ApiProperty({
    type: [String],
    example: [DELIVERY_EXAMPLE],
    description: 'The ids of the deliveries that started over',
  })
  deliveries!: string[];
}
