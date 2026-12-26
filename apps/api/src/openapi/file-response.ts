import { applyDecorators, type Type } from '@nestjs/common';
import { ApiExtraModels, ApiResponse, getSchemaPath } from '#openapi-decorators';

const TIME_LIMIT =
  'A file that takes longer than a minute breaks off, so ask for fewer days at a time when you have very many rows';

interface FileResponse {
  readonly json: Type;
  readonly csvColumns: object;
  readonly description: string;
}

export function ApiFileResponse({ json, csvColumns, description }: FileResponse): MethodDecorator {
  return applyDecorators(
    ApiExtraModels(json),
    ApiResponse({
      status: 200,
      description: `${description}. ${TIME_LIMIT}`,
      content: {
        'application/json': { schema: { $ref: getSchemaPath(json) } },
        'text/csv': { schema: { type: 'string' }, example: Object.keys(csvColumns).join(',') },
      },
    }),
  );
}
