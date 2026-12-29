import { ApiProperty } from '#openapi-decorators';

export class LivenessDto {
  @ApiProperty({ example: 'ok', description: 'Always `ok`.' })
  status!: string;

  @ApiProperty({ example: 'api', description: 'The part of zkpay that answers. Always `api`.' })
  role!: string;

  @ApiProperty({
    example: 'v2.0.20261228-8aea982cfb3e-6220ff',
    description: 'The release that answers.',
  })
  version!: string;
}

export class StoreCheckDto {
  @ApiProperty({ example: true, description: '`true` if the check passed.' })
  ok!: boolean;
}

export class ReadinessChecksDto {
  @ApiProperty({
    type: StoreCheckDto,
    description: 'Whether the database answers and has the tables this release needs.',
  })
  postgres!: StoreCheckDto;

  @ApiProperty({ type: StoreCheckDto })
  redis!: StoreCheckDto;
}

export class ReadinessDto extends LivenessDto {
  @ApiProperty({ example: 'ready', description: '`ready` or `not_ready`.' })
  declare status: string;

  @ApiProperty({ type: ReadinessChecksDto })
  checks!: ReadinessChecksDto;
}
