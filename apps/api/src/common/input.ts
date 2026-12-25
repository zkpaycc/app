import { Injectable, type ArgumentMetadata, type PipeTransform } from '@nestjs/common';
import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import { z } from 'zod';

export function parseInput<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
  part?: string,
): z.output<Schema> {
  const { success, data, error } = schema.safeParse(value, { error: explain });
  if (success) return data;

  const [issue] = error.issues;
  const path = [...(part === undefined ? [] : [part]), ...(issue?.path ?? [])];
  if (issue?.code === 'unrecognized_keys') {
    const field = toFieldName([...path, ...issue.keys.slice(0, 1)]);
    throw invalidRequest(`This route does not take "${field}".`, field);
  }
  if (path.length === 0) {
    throw invalidRequest(
      issue?.code === 'custom'
        ? `${issue.message}.`
        : 'Send a JSON object, with the header "content-type: application/json".',
    );
  }
  const field = toFieldName(path);
  throw invalidRequest(`${field} ${issue?.message ?? 'is not valid'}.`, field);
}

@Injectable()
export class InputPipe implements PipeTransform {
  transform(value: unknown, { schema, type, data }: ArgumentMetadata): unknown {
    if (!(schema instanceof z.ZodType)) return value;
    return parseInput(schema, value, type === 'param' ? data : undefined);
  }
}

export function invalidRequest(message: string, param?: string): ApiDomainError {
  return new ApiDomainError(
    400,
    API_ERROR_CODES.invalidRequest,
    message,
    param === undefined ? {} : { param },
  );
}

const TYPE_NAMES: Readonly<Record<string, string>> = {
  string: 'text',
  number: 'a number',
  int: 'a whole number',
  boolean: 'true or false',
  array: 'a list',
  object: 'an object',
  record: 'an object',
};

const explain: z.core.$ZodErrorMap = (issue) => {
  switch (issue.code) {
    case 'invalid_type':
      return issue.input === undefined
        ? 'is required'
        : `must be ${TYPE_NAMES[issue.expected] ?? issue.expected}`;
    case 'invalid_value':
      return `must be ${issue.values.map((value) => JSON.stringify(value)).join(' or ')}`;
    case 'invalid_key':
      return issue.issues[0]?.message;
    case 'too_small':
      return `must ${describeLimit('at least', issue.minimum, issue.origin)}`;
    case 'too_big':
      return `must ${describeLimit('at most', issue.maximum, issue.origin)}`;
    default:
      return undefined;
  }
};

function describeLimit(bound: string, limit: number | bigint, origin: string): string {
  const units: Readonly<Record<string, readonly [string, string]>> = {
    string: ['character', 'characters'],
    array: ['entry', 'entries'],
  };
  const unit = units[origin];
  if (unit === undefined) return `be ${bound} ${String(limit)}`;
  return `have ${bound} ${String(limit)} ${unit[Number(limit) === 1 ? 0 : 1]}`;
}

function toFieldName(path: readonly PropertyKey[]): string {
  return path
    .map((part) => (typeof part === 'number' ? `[${String(part)}]` : `.${String(part)}`))
    .join('')
    .replace(/^\./, '');
}
