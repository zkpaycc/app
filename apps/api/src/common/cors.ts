import type { ApiConfig } from '@app/domain';
import type {
  CorsOptions,
  CorsOptionsDelegate,
} from '@nestjs/common/interfaces/external/cors-options.interface.js';
import type { Request } from 'express';

/** None of these needs a key or a session. */
const OPEN_TO_ANY_SITE: readonly (readonly [method: string, path: RegExp])[] = [
  ['POST', /^\/v2\/payments$/],
  ['GET', /^\/v2\/payments\/[^/]+$/],
  ['GET', /^\/v2\/transfers$/],
  ['GET', /^\/v2\/registry$/],
  ['GET', /^\/v2\/openapi\.json$/],
];

const PREFLIGHT_LASTS_SECONDS = 7_200;
const OPEN_HEADERS = ['Content-Type', 'Idempotency-Key', 'If-None-Match'];
const DASHBOARD_HEADERS = [
  ...OPEN_HEADERS,
  'Authorization',
  'X-Zkpay-Action-Nonce',
  'X-Zkpay-Action-Signature',
];

const EXPOSED_HEADERS = [
  'X-Request-Id',
  'X-Zkpay-Registry-Sha256',
  'Retry-After',
  'ETag',
  'Idempotent-Replayed',
];

export function corsFor(config: ApiConfig): CorsOptionsDelegate<Request> {
  return (req, callback) => {
    const origin = req.header('origin') ?? '';
    const isDashboard = isDashboardOrigin(origin, config);
    const options: CorsOptions = {
      origin: isOpenToAnySite(req) ? '*' : isDashboard && origin,
      methods: ['GET', 'POST', 'PATCH', 'DELETE'],
      allowedHeaders: isDashboard ? DASHBOARD_HEADERS : OPEN_HEADERS,
      exposedHeaders: EXPOSED_HEADERS,
      maxAge: PREFLIGHT_LASTS_SECONDS,
    };
    callback(null, options);
  };
}

function isOpenToAnySite(req: Request): boolean {
  const method = req.header('access-control-request-method') ?? req.method;
  return OPEN_TO_ANY_SITE.some(([open, path]) => open === method && path.test(req.path));
}

function isDashboardOrigin(origin: string, { corsOrigins, NODE_ENV }: ApiConfig): boolean {
  const isLocal = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);
  return corsOrigins.includes(origin) || (NODE_ENV !== 'production' && isLocal);
}
