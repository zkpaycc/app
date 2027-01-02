import { LOGGED_ATTEMPTS } from '@app/db';
import { KNOWN_EVENT_TYPES, WEBHOOK_ENVELOPE_VERSION } from '@app/domain';
import { ApiProperty } from '#openapi-decorators';
import { EVENT, PAYMENT, WEBHOOK_ENDPOINT } from './examples.dto.js';
import { ApiOpenEnum } from './open-enum.js';

export class EventDeliveryDto {
  @ApiProperty({
    example: EVENT.delivery_id,
    description: 'The id of the delivery: the event id, a colon and the endpoint id.',
  })
  id!: string;

  @ApiProperty({
    example: WEBHOOK_ENDPOINT.id,
    description: 'The id of the webhook endpoint that the event goes to.',
  })
  endpoint_id!: string;

  @ApiProperty({ example: 2, description: 'The version of the event body that the endpoint gets.' })
  envelope_version!: number;

  @ApiOpenEnum(['pending', 'retrying', 'delivered', 'failed'], {
    example: 'delivered',
    description:
      '`pending`: no attempt has ended yet. `retrying`: an attempt failed and another one follows. `delivered`: your server answered 2xx. `failed`: zkpay stopped trying.',
  })
  status!: string;

  @ApiProperty({
    example: 1,
    description:
      'How many attempts were made, including those from before you sent the event again.',
  })
  attempt_count!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 204,
    description:
      'The HTTP status your server answered the last attempt with. `null` if it did not answer or there was no attempt yet.',
  })
  last_status_code!: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description:
      'Why the last attempt failed, such as `http_500` or `timeout`. `null` if it did not fail or there was no attempt yet.',
  })
  last_error!: string | null;
}

export class EventDto {
  @ApiProperty({
    example: EVENT.id,
    description:
      'The id of the event, also in the `webhook-id` header. It stays the same when the event is sent again, so use it to skip duplicates.',
  })
  id!: string;

  @ApiOpenEnum(KNOWN_EVENT_TYPES, {
    example: EVENT.type,
    description: 'What happened, such as `payment.confirmed`.',
  })
  type!: string;

  @ApiProperty({
    example: EVENT.created_at,
    description: 'When the event was created, in UTC.',
  })
  created_at!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: PAYMENT.id,
    description:
      'The id of the payment that the event is about. `null` if it is not about a payment.',
  })
  payment!: string | null;

  @ApiProperty({
    type: [EventDeliveryDto],
    description: 'One entry for each endpoint that the event goes to.',
  })
  deliveries!: EventDeliveryDto[];
}

export class EventListDto {
  @ApiProperty({ type: [EventDto], description: 'Your events, newest first.' })
  data!: EventDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'Send it as `cursor` to get the next page. `null` on the last page.',
  })
  next_cursor!: string | null;
}

export class DeliveryAttemptDto {
  @ApiProperty({ example: 1, description: 'The number of the attempt. The first one is 1.' })
  attempt!: number;

  @ApiProperty({
    example: EVENT.attempted_at,
    description: 'When the attempt was made, in UTC.',
  })
  at!: string;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 204,
    description: 'The HTTP status your server answered with. `null` if it did not answer.',
  })
  status_code!: number | null;

  @ApiProperty({ example: 312, description: 'How long the attempt took, in milliseconds.' })
  duration_ms!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description:
      'Why the attempt failed, such as `http_500` or `timeout`. `null` if it did not fail.',
  })
  error!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: EVENT.signer_address,
    description:
      'The address of the zkpay key that signed the event, as in the `webhook-signature` header. `null` if nothing was signed.',
  })
  signer_address!: string | null;
}

export class DetailedDeliveryDto extends EventDeliveryDto {
  @ApiProperty({
    type: [DeliveryAttemptDto],
    description: `The last ${String(LOGGED_ATTEMPTS)} attempts, oldest first.`,
  })
  attempts!: DeliveryAttemptDto[];
}

export class EventDetailDto extends EventDto {
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string' },
    example: { [WEBHOOK_ENVELOPE_VERSION]: EVENT.body },
    description: 'The exact body that zkpay signs and sends, by envelope version.',
  })
  bodies!: Record<string, string>;

  @ApiProperty({
    type: [DetailedDeliveryDto],
    description: 'One entry for each endpoint that the event goes to, with its attempts.',
  })
  declare deliveries: DetailedDeliveryDto[];
}

export class ResentEventDto {
  @ApiProperty({
    type: [String],
    example: [EVENT.delivery_id],
    description: 'The ids of the deliveries that started over.',
  })
  deliveries!: string[];
}
