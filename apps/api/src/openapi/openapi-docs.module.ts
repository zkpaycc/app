import { Module, type DynamicModule } from '@nestjs/common';
import { ApiModule } from '../api.module.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { WebhooksDocsController } from './webhooks.controller.js';

/** Only the document is made from it. The api itself starts `ApiModule`. */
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
