import { API_ERROR_CODES } from '@app/domain';
import { ApiProperty, ApiPropertyOptional } from '#openapi-decorators';
import { ApiOpenEnum } from './open-enum.js';

export class ApiErrorBodyDto {
  @ApiOpenEnum(Object.values(API_ERROR_CODES).sort(), { example: 'invalid_id' })
  code!: string;

  @ApiProperty({ example: 'The id text mixes upper and lower case.' })
  message!: string;

  @ApiPropertyOptional({ example: 'id' })
  param?: string;

  @ApiProperty({ example: 'req_01JF9Q2Z8K3M4N5P6R7S8T9V0W' })
  request_id!: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  details?: Record<string, unknown>;
}

export class ApiErrorEnvelopeDto {
  @ApiProperty({ type: ApiErrorBodyDto })
  error!: ApiErrorBodyDto;
}
