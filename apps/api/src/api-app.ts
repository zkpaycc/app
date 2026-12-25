import 'reflect-metadata';
import { createLogger } from '@app/domain';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { ApiModule } from './api.module.js';
import { keepConnections } from './common/connections.js';
import { corsFor } from './common/cors.js';
import { MAX_BODY_BYTES } from './common/errors.filter.js';
import type { ZkpayRequest } from './common/http.types.js';
import { nestLogInto } from './common/nest-log.js';
import { createRequestContext } from './common/request-context.js';
import type { ApiRuntimeService } from './runtime/api-runtime.service.js';

const logger = createLogger('api');

export async function createApiNestApp(
  runtime: ApiRuntimeService,
): Promise<NestExpressApplication> {
  const { config } = runtime;

  // Cloudflare limits exact paths, so no other spelling of a path may reach a route.
  const expressApp = express();
  expressApp.enable('case sensitive routing');
  expressApp.enable('strict routing');

  const app = await NestFactory.create<NestExpressApplication>(
    ApiModule.register(runtime),
    new ExpressAdapter(expressApp),
    { bodyParser: false, logger: nestLogInto(logger), abortOnError: false },
  );
  keepConnections(app.getHttpServer());
  app.use(helmet());
  app.enableCors(corsFor(config));
  app.use(createRequestContext(config.IP_HASH_PEPPER));
  if (config.NODE_ENV !== 'test') app.use(logRequests);
  app.use(express.json({ limit: MAX_BODY_BYTES }));
  await app.init();
  return app;
}

function logRequests(req: Request, res: Response, next: NextFunction): void {
  const startedAt = Date.now();
  res.on('finish', () => {
    logger.info('http_request', {
      request_id: (req as ZkpayRequest).requestId,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      duration_ms: Date.now() - startedAt,
    });
  });
  next();
}
