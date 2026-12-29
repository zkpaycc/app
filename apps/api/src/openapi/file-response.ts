import { applyDecorators, type Type } from '@nestjs/common';
import { ApiExtraModels, ApiResponse, getSchemaPath } from '#openapi-decorators';

const LIMITS =
  'You can ask for 10 files a minute. A file that takes longer than 15 minutes breaks off, so ask for fewer days at a time if you have millions of payments.';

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
      description: `${description} ${LIMITS}`,
      content: {
        'application/json': { schema: { $ref: getSchemaPath(json) } },
        'text/csv': { schema: { type: 'string' }, example: Object.keys(csvColumns).join(',') },
      },
    }),
  );
}
