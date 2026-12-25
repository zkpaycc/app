import { createHash } from 'node:crypto';
import {
  Inject,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import {
  acquireRedisIdempotency,
  persistRedisIdempotency,
  releaseRedisIdempotency,
} from '@app/db';
import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import type { Response } from 'express';
import { EMPTY, Observable, catchError, from, mergeMap, switchMap, throwError } from 'rxjs';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import type { ZkpayRequest } from './http.types.js';

const PRINTABLE_ASCII_RE = /^[\x20-\x7E]{1,255}$/;
const LEASE_MS = 5 * 60 * 1000; // 5-minute crash recovery lease (`D-173`)
const RETENTION_SECONDS = 24 * 60 * 60; // 24-hour idempotency replay window

// Saved responses live in Valkey for a day, so anonymous callers get them only where the Cloudflare
// rule limits each IP.
/** The same request can succeed once the caller fixes something outside it, so these are not saved. */
const FIXABLE_ELSEWHERE: ReadonlySet<string> = new Set([
  API_ERROR_CODES.endpointUnreachable,
  API_ERROR_CODES.destinationNotPinned,
]);

const ANONYMOUS_IDEMPOTENT_PATH = '/v2/payments';

function supportsIdempotency(req: ZkpayRequest): boolean {
  if (req.method.toUpperCase() !== 'POST') return false;
  return req.auth.kind !== 'anonymous' || req.path === ANONYMOUS_IDEMPOTENT_PATH;
}

function computeScope(req: ZkpayRequest): string {
  if (req.auth.kind === 'api_key') {
    return `merchant:${req.auth.merchantId}`;
  }
  if (req.auth.kind === 'session' && req.auth.merchantId !== null) {
    return `merchant:${req.auth.merchantId}`;
  }
  return `ip:${req.clientIpHash.toString('hex')}`;
}

function computeRequestHashHex(req: ZkpayRequest): string {
  const hash = createHash('sha256');
  hash.update(req.method.toUpperCase());
  hash.update('\0');
  hash.update(req.originalUrl.split('?')[0] ?? req.path);
  hash.update('\0');
  if (req.rawBodyBuffer !== undefined) {
    hash.update(req.rawBodyBuffer);
  } else if (req.body !== undefined) {
    hash.update(JSON.stringify(req.body));
  }
  return hash.digest('hex');
}

/**
 * Global `Idempotency-Key` interceptor for POST endpoints (anonymous callers: creates only) backed by atomic Redis Lua (`API-07`, `D-173`):
 * - 5-minute crash-recovery in-flight lock (`PX`)
 * - 24-hour response replay cache (`EX`)
 * - Zero Postgres writes/locks on every POST request.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<ZkpayRequest>();
    const res = http.getResponse<Response>();

    if (!supportsIdempotency(req)) {
      return next.handle();
    }

    const rawHeader = req.header('idempotency-key');
    if (rawHeader === undefined) {
      return next.handle();
    }

    if (!PRINTABLE_ASCII_RE.test(rawHeader)) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Idempotency-Key must be 1 to 255 printable ASCII characters.',
        { param: 'Idempotency-Key' },
      );
    }

    const scope = computeScope(req);
    const requestHashHex = computeRequestHashHex(req);
    const key = rawHeader;

    return from(this.acquireOrReplay(scope, key, requestHashHex)).pipe(
      switchMap((acquired) => {
        if (acquired.kind === 'replay') {
          res.setHeader('Idempotent-Replayed', 'true');
          res.status(acquired.statusCode).json(acquired.response);
          return EMPTY;
        }

        return next.handle().pipe(
          mergeMap((body: unknown) => {
            const statusCode = res.statusCode;
            return from(
              persistRedisIdempotency(
                this.runtime.redis,
                scope,
                key,
                requestHashHex,
                statusCode,
                body,
                RETENTION_SECONDS,
              ).then(() => body),
            );
          }),
          catchError((err: unknown) => {
            const finish =
              !(err instanceof ApiDomainError) ||
              err.status >= 500 ||
              FIXABLE_ELSEWHERE.has(err.code)
                ? releaseRedisIdempotency(this.runtime.redis, scope, key)
                : persistRedisIdempotency(
                    this.runtime.redis,
                    scope,
                    key,
                    requestHashHex,
                    err.status,
                    err.toEnvelope(req.requestId),
                    RETENTION_SECONDS,
                  );
            return from(finish).pipe(switchMap(() => throwError(() => err)));
          }),
        );
      }),
    );
  }

  private async acquireOrReplay(
    scope: string,
    key: string,
    requestHashHex: string,
  ): Promise<
    | { readonly kind: 'acquired' }
    | { readonly kind: 'replay'; readonly statusCode: number; readonly response: unknown }
  > {
    let result;
    try {
      result = await acquireRedisIdempotency(
        this.runtime.redis,
        scope,
        key,
        requestHashHex,
        LEASE_MS,
      );
    } catch {
      throw new ApiDomainError(
        503,
        API_ERROR_CODES.serviceUnavailable,
        'Idempotency store temporarily unavailable.',
        { retryAfterSeconds: 5 },
      );
    }

    if (result.kind === 'acquired') {
      return { kind: 'acquired' };
    }
    if (result.kind === 'replay') {
      return result;
    }
    if (result.reason === 'in_progress') {
      throw new ApiDomainError(
        409,
        API_ERROR_CODES.idempotencyConflict,
        'A request with this Idempotency-Key is currently in progress.',
        { details: { reason: 'in_progress' } },
      );
    }
    throw new ApiDomainError(
      409,
      API_ERROR_CODES.idempotencyConflict,
      'Idempotency-Key was already used with a different request payload.',
    );
  }
}
