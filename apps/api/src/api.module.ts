import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { AuthGuard } from './auth/auth.guard.js';
import { CredentialsService } from './auth/credentials.service.js';
import { OwnerActionsService } from './auth/owner-actions.service.js';
import { SignInService } from './auth/sign-in.service.js';
import { ApiExceptionFilter } from './common/errors.filter.js';
import { InputPipe } from './common/input.js';
import { ApiKeysController } from './controllers/api-keys.controller.js';
import { AuthController } from './controllers/auth.controller.js';
import { DestinationsController } from './controllers/destinations.controller.js';
import { EventsController } from './controllers/events.controller.js';
import { ExportsController } from './controllers/exports.controller.js';
import { ForwardsController } from './controllers/forwards.controller.js';
import { HealthController } from './controllers/health.controller.js';
import { MerchantsController } from './controllers/merchants.controller.js';
import { PaymentsController } from './controllers/payments.controller.js';
import { TeamController } from './controllers/team.controller.js';
import { TransfersController } from './controllers/transfers.controller.js';
import { WebhookEndpointsController } from './controllers/webhook-endpoints.controller.js';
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
        DestinationsController,
        ApiKeysController,
        TeamController,
        PaymentsController,
        TransfersController,
        ForwardsController,
        ExportsController,
        WebhookEndpointsController,
        EventsController,
      ],
      providers: [
        { provide: API_RUNTIME_TOKEN, useValue: runtime },
        CredentialsService,
        SignInService,
        OwnerActionsService,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_PIPE, useClass: InputPipe },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
      ],
      exports: [API_RUNTIME_TOKEN],
    };
  }
}
