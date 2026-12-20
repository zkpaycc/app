import { Module, type DynamicModule } from '@nestjs/common';
import { ApiModule } from '../api.module.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { WebhooksDocsController } from './webhooks.controller.js';

/**
 * Docs-only NestJS module combining `ApiModule` and `WebhooksDocsController` for OpenAPI 3.1.0
 * generation (`05-backend/README.md` "Versioning and OpenAPI"). Never booted in production.
 */
@Module({})
export class OpenApiDocsModule {
  static register(runtime: ApiRuntimeService): DynamicModule {
    return {
      module: OpenApiDocsModule,
      imports: [ApiModule.register(runtime)],
      controllers: [WebhooksDocsController],
    };
  }
}
