import { API_ERROR_CODES } from '@app/domain';
import { ApiProperty, ApiPropertyOptional } from '#openapi-decorators';
import { REFUSAL } from './examples.dto.js';
import { ApiOpenEnum } from './open-enum.js';

export class ApiErrorBodyDto {
  @ApiOpenEnum(Object.values(API_ERROR_CODES).sort(), {
    example: REFUSAL.code,
    description: 'What went wrong, for your software to act on.',
  })
  code!: string;

  @ApiProperty({
    example: REFUSAL.message,
    description: 'What went wrong, in a sentence for people. The wording can change.',
  })
  message!: string;

  @ApiPropertyOptional({
    example: REFUSAL.param,
    description: 'The field, parameter or header that caused the error, if there is one.',
  })
  param?: string;

  @ApiProperty({
    example: REFUSAL.request_id,
    description:
      'The id of this request, also in the `X-Request-Id` header. Send it along when you write to support.',
  })
  request_id!: string;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    example: REFUSAL.details,
    description: 'More about the error. What it holds depends on `code`.',
  })
  details?: Record<string, unknown>;
}

export class ApiErrorEnvelopeDto {
  @ApiProperty({ type: ApiErrorBodyDto })
  error!: ApiErrorBodyDto;
}
