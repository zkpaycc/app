import 'reflect-metadata';
import { RegistryProvider } from '@app/chain';
import { createAppDataSource, createIdleRetiringRedisClient } from '@app/db';
import { createLogger, parseApiConfig, type ApiConfig } from '@app/domain';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { ApiModule } from './api.module.js';
import {
  MAX_RAW_BODY_BYTES,
  createRequestContextMiddleware,
} from './common/errors.filter.js';
import type { ZkpayRequest } from './common/http.types.js';
import {
  ApiRuntimeService,
  type ApiRuntimeOptions,
} from './runtime/api-runtime.service.js';

export { ApiModule } from './api.module.js';
export { AuthGuard } from './auth/auth.guard.js';
export { AuthService, generateApiKeyToken } from './auth/auth.service.js';
export * from './auth/decorators.js';
export * from './auth/verifiers.js';
export * from './common/errors.filter.js';
export * from './common/http.types.js';
export {
  API_RUNTIME_TOKEN,
  ApiRuntimeService,
  type ApiRuntimeOptions,
  type OwnerEmailNotification,
  type OwnerEmailSender,
} from './runtime/api-runtime.service.js';

export interface RunningApiApp {
  readonly app: INestApplication;
  readonly config: ApiConfig;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly subscriberRedis: Redis | undefined;
  readonly registry: RegistryProvider;
  readonly runtime: ApiRuntimeService;
  readonly port: number;
  shutdown(): Promise<void>;
}

/**
 * Configures a hardened NestJS 12 + Express application (`API-14`):
 * - `helmet()` security headers
 * - strict CORS origin allowlist from `CORS_ORIGINS`
 * - `trust proxy` from `TRUST_PROXY_HOPS`
 * - exact path matching, because the Cloudflare rate limits match exact paths
 * - 16,384-byte raw JSON body cap (returns `413 request_too_large` in v2 error envelope)
 * - request context middleware (`req_<ULID>`, HMAC IP hash)
 * - Swagger UI is NEVER mounted in production (`API-14`).
 */
export async function createApiNestApp(
  runtime: ApiRuntimeService,
): Promise<NestExpressApplication> {
  const expressApp = express();
  expressApp.enable('case sensitive routing');
  expressApp.enable('strict routing');
  expressApp.disable('x-powered-by');

  const app = await NestFactory.create<NestExpressApplication>(
    ApiModule.register(runtime),
    new ExpressAdapter(expressApp),
    {
      bodyParser: false,
      logger: runtime.config.NODE_ENV === 'test' ? false : ['error', 'warn', 'log'],
    },
  );

  app.set('trust proxy', runtime.config.TRUST_PROXY_HOPS);

  expressApp.use(helmet());

  const allowedOrigins = new Set(runtime.config.corsOrigins);
  app.enableCors({
    origin: (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => {
      if (origin === undefined || origin.length === 0) {
        cb(null, true);
        return;
      }
      if (allowedOrigins.has(origin)) {
        cb(null, true);
        return;
      }
      if (
        runtime.config.NODE_ENV !== 'production' &&
        (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:'))
      ) {
        cb(null, true);
        return;
      }
      cb(null, false);
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Authorization',
      'Content-Type',
      'Idempotency-Key',
      'If-None-Match',
      'X-Zkpay-Action-Nonce',
      'X-Zkpay-Action-Signature',
    ],
    exposedHeaders: [
      'X-Request-Id',
      'Idempotent-Replayed',
      'X-Zkpay-Registry-Sha256',
      'Retry-After',
      'ETag',
    ],
    credentials: false,
  });

  expressApp.use(createRequestContextMiddleware(runtime.config.IP_HASH_PEPPER));

  if (runtime.config.NODE_ENV !== 'test') {
    const httpLogger = createLogger('api');
    expressApp.use((req: Request, res: Response, next: NextFunction): void => {
      const startMs = Date.now();
      res.on('finish', () => {
        const zreq = req as ZkpayRequest;
        httpLogger.info('http_request', {
          request_id: zreq.requestId,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          duration_ms: Date.now() - startMs,
        });
      });
      next();
    });
  }

  // Enforce 16,384-byte body cap before parsing (`API-05`, `API-10`)
  expressApp.use(
    express.json({
      limit: MAX_RAW_BODY_BYTES,
      verify: (req: Request, _res: Response, buf: Buffer) => {
        (req as ZkpayRequest).rawBodyBuffer = buf;
      },
    }),
  );

  // Convert body-parser 413 / 400 errors into exact v2 error envelope
  expressApp.use((err: unknown, req: Request, res: Response, next: NextFunction): void => {
    const zreq = req as ZkpayRequest;
    if (
      typeof err === 'object' &&
      err !== null &&
      'type' in err &&
      (err as { type?: unknown }).type === 'entity.too.large'
    ) {
      res.status(413).json({
        error: {
          code: 'request_too_large',
          message: `Request body exceeds ${String(MAX_RAW_BODY_BYTES)} bytes.`,
          request_id: zreq.requestId,
        },
      });
      return;
    }
    if (
      err instanceof SyntaxError &&
      'status' in err &&
      (err as { status?: unknown }).status === 400
    ) {
      res.status(400).json({
        error: {
          code: 'invalid_request',
          message: 'Malformed JSON request body.',
          request_id: zreq.requestId,
        },
      });
      return;
    }
    next(err);
  });

  await app.init();
  return app;
}

export interface StartApiProcessOverrides {
  readonly readerOverrides?: Readonly<Record<string, unknown>>;
  readonly allowHttpWebhookLocalhost?: boolean;
  readonly notifyOwnerEmail?: ApiRuntimeOptions['notifyOwnerEmail'];
}

export async function startApiProcess(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: StartApiProcessOverrides = {},
): Promise<RunningApiApp> {
  const config = parseApiConfig(env);
  const logger = createLogger('api', {
    minLevel: config.NODE_ENV === 'test' ? 'error' : 'info',
  });
  const registry = new RegistryProvider({
    ...(config.REGISTRY_OVERRIDE_PATH !== undefined
      ? { overridePath: config.REGISTRY_OVERRIDE_PATH }
      : {}),
    nodeEnv: config.NODE_ENV,
    enabledNetworks: config.enabledNetworks,
    testnetOnly: config.testnetOnly,
  });

  const dataSource = createAppDataSource(config.DATABASE_URL);
  await dataSource.initialize();

  const redis = createIdleRetiringRedisClient(config.REDIS_URL, {
    ...(config.REDIS_TLS_CA_CERT !== undefined ? { caCertPem: config.REDIS_TLS_CA_CERT } : {}),
  });

  const subscriberRedis = createIdleRetiringRedisClient(config.REDIS_URL, {
    ...(config.REDIS_TLS_CA_CERT !== undefined ? { caCertPem: config.REDIS_TLS_CA_CERT } : {}),
  });

  const runtime = new ApiRuntimeService({
    config,
    dataSource,
    redis,
    subscriberRedis,
    registry,
    ...(overrides.readerOverrides !== undefined
      ? { readerOverrides: overrides.readerOverrides }
      : {}),
    ...(overrides.allowHttpWebhookLocalhost !== undefined
      ? { allowHttpWebhookLocalhost: overrides.allowHttpWebhookLocalhost }
      : {}),
    ...(overrides.notifyOwnerEmail !== undefined
      ? { notifyOwnerEmail: overrides.notifyOwnerEmail }
      : {}),
  });

  const app = await createApiNestApp(runtime);
  await app.listen(config.PORT, '0.0.0.0');

  const httpServer = app.getHttpServer() as { address(): { port: number } | string | null };
  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : config.PORT;

  logger.info('api_started', {
    port,
    enabled_networks: config.enabledNetworks,
    image_digest: config.IMAGE_DIGEST,
  });

  let stopped = false;
  const shutdown = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    logger.info('api_stopping');
    await runtime.closeQueues();
    await app.close();
    await Promise.allSettled([subscriberRedis.quit(), redis.quit(), dataSource.destroy()]);
  };

  return { app, config, dataSource, redis, subscriberRedis, registry, runtime, port, shutdown };
}
