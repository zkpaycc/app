import { ApiProperty } from '#openapi-decorators';

export class LivenessDto {
  @ApiProperty({ example: 'ok' })
  status!: string;

  @ApiProperty({ example: 'api' })
  role!: string;

  @ApiProperty({ example: 'v2.1.0', description: 'The release that answers' })
  version!: string;
}

export class StoreCheckDto {
  @ApiProperty({ example: true })
  ok!: boolean;
}

export class ReadinessChecksDto {
  @ApiProperty({ type: StoreCheckDto, description: 'It answers, and has the tables this release needs' })
  postgres!: StoreCheckDto;

  @ApiProperty({ type: StoreCheckDto })
  redis!: StoreCheckDto;
}

export class ReadinessDto extends LivenessDto {
  @ApiProperty({ example: 'ready', description: '`ready` or `not_ready`' })
  declare status: string;

  @ApiProperty({ type: ReadinessChecksDto })
  checks!: ReadinessChecksDto;
}
