import type { ApiPropertyOptions } from '@nestjs/swagger';
import { ApiProperty } from '#openapi-decorators';

/** Not an `enum`, because clients have to accept values that come later. */
export function ApiOpenEnum(
  values: readonly string[],
  options: ApiPropertyOptions & { readonly description: string },
): PropertyDecorator {
  const named = values.map((value) => `\`${value}\``);
  const isEachExplained = named.every((value) => options.description.includes(value));
  const described = {
    ...options,
    description: isEachExplained
      ? options.description
      : `${options.description} Known values: ${named.join(', ')}.`,
    'x-known-values': [...values],
  };
  return ApiProperty(described);
}
