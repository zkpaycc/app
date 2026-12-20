import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AuthGuard } from './auth/auth.guard.js';
import { AuthService } from './auth/auth.service.js';
import { ApiExceptionFilter } from './common/errors.filter.js';
import { IdempotencyInterceptor } from './common/idempotency.interceptor.js';
import { AuthController } from './controllers/auth.controller.js';
import { HealthController } from './controllers/health.controller.js';
import { MerchantsController } from './controllers/merchants.controller.js';
import { OrdersAndPublicController } from './controllers/orders-and-public.controller.js';
import { PaymentsController } from './controllers/payments.controller.js';
import { WebhooksController } from './controllers/webhooks.controller.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from './runtime/api-runtime.service.js';

@Module({})
export class ApiModule {
  static register(runtime: ApiRuntimeService): DynamicModule {
    return {
      module: ApiModule,
      controllers: [
        HealthController,
        AuthController,
        MerchantsController,
        PaymentsController,
        OrdersAndPublicController,
        WebhooksController,
      ],
      providers: [
        { provide: API_RUNTIME_TOKEN, useValue: runtime },
        AuthService,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
        { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
      ],
      exports: [API_RUNTIME_TOKEN, AuthService],
    };
  }
}
