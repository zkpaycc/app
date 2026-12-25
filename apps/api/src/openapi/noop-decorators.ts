import type * as swagger from '@nestjs/swagger';

const noopDecorator = () => (): void => undefined;

/**
 * What `#openapi-decorators` resolves to unless Node runs with `--conditions=openapi`, so the
 * deployed api needs no `@nestjs/swagger`. Only `generate.ts` reads the real decorators' metadata.
 */
export const ApiBearerAuth: typeof swagger.ApiBearerAuth = noopDecorator;
export const ApiBody: typeof swagger.ApiBody = noopDecorator;
export const ApiOperation: typeof swagger.ApiOperation = noopDecorator;
export const ApiProperty: typeof swagger.ApiProperty = noopDecorator;
export const ApiPropertyOptional: typeof swagger.ApiPropertyOptional = noopDecorator;
export const ApiQuery: typeof swagger.ApiQuery = noopDecorator;
export const ApiResponse: typeof swagger.ApiResponse = noopDecorator;
export const ApiSecurity: typeof swagger.ApiSecurity = noopDecorator;
export const ApiTags: typeof swagger.ApiTags = noopDecorator;
