import type { ApiPropertyOptions } from '@nestjs/swagger';
import { ApiProperty } from '#openapi-decorators';

/** Names the values that exist now, without an `enum`: clients have to accept new ones as well. */
export function ApiOpenEnum(
  values: readonly string[],
  options: ApiPropertyOptions,
): PropertyDecorator {
  const known = `Known values: ${values.map((value) => `\`${value}\``).join(', ')}`;
  const described = {
    ...options,
    description: options.description === undefined ? known : `${options.description}. ${known}`,
    'x-known-values': [...values],
  };
  return ApiProperty(described);
}
