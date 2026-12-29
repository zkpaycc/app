import { ApiProperty } from '#openapi-decorators';
import { PING, WEBHOOK_ENDPOINT } from './examples.dto.js';

export class WebhookEndpointDto {
  @ApiProperty({ example: WEBHOOK_ENDPOINT.id, description: 'The id of the endpoint.' })
  id!: string;

  @ApiProperty({
    example: WEBHOOK_ENDPOINT.url,
    description: 'The URL that your events go to.',
  })
  url!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description:
      'A new URL that has not answered a ping yet. Your events go to `url` until it does. `null` if there is none.',
  })
  pending_url!: string | null;

  @ApiProperty({ example: 2, description: 'The version of the event body that the endpoint gets.' })
  envelope_version!: number;

  @ApiProperty({
    example: 'active',
    description:
      '`verifying`: the URL has not answered its first ping and gets no events yet. `active`: it gets your events. `failing`: deliveries failed for 1 hour, or zkpay gave one up after its last attempt. A `failing` endpoint gets each event only once, until a 2xx answer makes it `active` again.',
  })
  status!: string;

  @ApiProperty({
    type: [String],
    nullable: true,
    example: WEBHOOK_ENDPOINT.types,
    description: 'The event types that the endpoint gets, or `null` for all of them.',
  })
  types!: string[] | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'When deliveries began to fail, in UTC. `null` once one gets through.',
  })
  failing_since!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'Always `null`, because zkpay does not disable endpoints.',
  })
  disabled_at!: string | null;

  @ApiProperty({
    example: WEBHOOK_ENDPOINT.created_at,
    description: 'When the endpoint was added, in UTC.',
  })
  created_at!: string;

  @ApiProperty({
    example: WEBHOOK_ENDPOINT.created_at,
    description: 'When the endpoint last changed, in UTC.',
  })
  updated_at!: string;
}

export class WebhookEndpointListDto {
  @ApiProperty({ type: [WebhookEndpointDto], description: 'Your webhook endpoints, newest first.' })
  data!: WebhookEndpointDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'Always `null`, because this list has one page.',
  })
  next_cursor!: string | null;
}

export class TestPingDto {
  @ApiProperty({
    example: PING.id,
    description:
      'The id of the ping event. Read it with `GET /v2/events/{id}` to see how your server answered.',
  })
  event_id!: string;

  @ApiProperty({ example: WEBHOOK_ENDPOINT.id, description: 'The id of the endpoint.' })
  endpoint_id!: string;

  @ApiProperty({
    example: 'queued',
    description: 'Always `queued`, because the ping is sent after this answer.',
  })
  status!: string;
}
