import { createHash } from 'node:crypto';
import {
  Inject,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { IdempotencyKeyEntity } from '@app/db';
import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import type { Response } from 'express';
import { EMPTY, Observable, catchError, from, mergeMap, switchMap, throwError } from 'rxjs';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import type { ZkpayRequest } from './http.types.js';

const PRINTABLE_ASCII_RE = /^[\x20-\x7E]{1,255}$/;
const LEASE_MS = 5 * 60 * 1000; // 5-minute crash recovery lease (`D-173`)
const RETENTION_MS = 24 * 60 * 60 * 1000; // 24-hour idempotency replay window

function computeScope(req: ZkpayRequest): string {
  if (req.auth.kind === 'api_key') {
    return `merchant:${req.auth.merchantId}`;
  }
  if (req.auth.kind === 'session' && req.auth.merchantId !== null) {
    return `merchant:${req.auth.merchantId}`;
  }
  return `ip:${req.clientIpHash.toString('hex')}`;
}

function computeRequestHash(req: ZkpayRequest): Buffer {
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
  return hash.digest();
}

/**
 * Global `Idempotency-Key` interceptor for POST endpoints (`API-07`, `D-173`).
 * Uses `idempotency_keys.locked_until` (5 min lease) so crashed requests recover cleanly.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<ZkpayRequest>();
    const res = http.getResponse<Response>();

    if (req.method.toUpperCase() !== 'POST') {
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
    const requestHash = computeRequestHash(req);
    const key = rawHeader;

    return from(this.acquireOrReplay(scope, key, requestHash)).pipe(
      switchMap((acquired) => {
        if (acquired.kind === 'replay') {
          res.setHeader('Idempotent-Replayed', 'true');
          res.status(acquired.statusCode).json(acquired.response);
          return EMPTY;
        }

        return next.handle().pipe(
          mergeMap((body: unknown) => {
            const statusCode = res.statusCode;
            return from(this.persistResponse(scope, key, statusCode, body).then(() => body));
          }),
          catchError((err: unknown) => {
            // Release lock on 5xx or endpoint_unreachable so caller can retry cleanly (`webhooks.md`)
            const finish =
              !(err instanceof ApiDomainError) ||
              err.status >= 500 ||
              err.code === API_ERROR_CODES.endpointUnreachable
                ? this.releaseLock(scope, key)
                : this.persistResponse(scope, key, err.status, err.toEnvelope(req.requestId));
            return from(finish).pipe(switchMap(() => throwError(() => err)));
          }),
        );
      }),
    );
  }

  private async acquireOrReplay(
    scope: string,
    key: string,
    requestHash: Buffer,
  ): Promise<
    | { readonly kind: 'acquired' }
    | { readonly kind: 'replay'; readonly statusCode: number; readonly response: unknown }
  > {
    const ds = this.runtime.dataSource;
    const now = new Date();
    const lockedUntil = new Date(now.getTime() + LEASE_MS);

    return ds.transaction(async (mgr) => {
      const inserted: Array<{ key: string }> = await mgr.query(
        `
        INSERT INTO idempotency_keys (scope, key, request_hash, status_code, locked_until, response)
        VALUES ($1, $2, $3, NULL, $4, NULL)
        ON CONFLICT (scope, key) DO NOTHING
        RETURNING key
        `,
        [scope, key, requestHash, lockedUntil],
      );
      if (inserted.length > 0) {
        return { kind: 'acquired' as const };
      }

      const existing = await mgr
        .getRepository(IdempotencyKeyEntity)
        .createQueryBuilder('ik')
        .setLock('pessimistic_write')
        .where('ik.scope = :scope', { scope })
        .andWhere('ik.key = :key', { key })
        .getOne();

      if (existing === null) {
        await mgr.query(
          `
          INSERT INTO idempotency_keys (scope, key, request_hash, status_code, locked_until, response)
          VALUES ($1, $2, $3, NULL, $4, NULL)
          `,
          [scope, key, requestHash, lockedUntil],
        );
        return { kind: 'acquired' as const };
      }

      // Expired (>24h): replace cleanly
      if (now.getTime() - existing.createdAt.getTime() > RETENTION_MS) {
        await mgr.query(
          `
          UPDATE idempotency_keys
          SET request_hash = $3, status_code = NULL, locked_until = $4, response = NULL, created_at = now()
          WHERE scope = $1 AND key = $2
          `,
          [scope, key, requestHash, lockedUntil],
        );
        return { kind: 'acquired' as const };
      }

      if (!existing.requestHash.equals(requestHash)) {
        throw new ApiDomainError(
          409,
          API_ERROR_CODES.idempotencyConflict,
          'Idempotency-Key was already used with a different request payload.',
        );
      }

      if (existing.statusCode !== null) {
        return {
          kind: 'replay' as const,
          statusCode: existing.statusCode,
          response: existing.response,
        };
      }

      // In progress: check crash-recovery lease
      if (existing.lockedUntil !== null && existing.lockedUntil.getTime() > now.getTime()) {
        throw new ApiDomainError(
          409,
          API_ERROR_CODES.idempotencyConflict,
          'A request with this Idempotency-Key is currently in progress.',
          { details: { reason: 'in_progress' } },
        );
      }

      // Lease expired (prior worker crashed): take over lease
      await mgr.query(
        `UPDATE idempotency_keys SET locked_until = $3 WHERE scope = $1 AND key = $2`,
        [scope, key, lockedUntil],
      );
      return { kind: 'acquired' as const };
    });
  }

  private async persistResponse(
    scope: string,
    key: string,
    statusCode: number,
    response: unknown,
  ): Promise<void> {
    try {
      await this.runtime.dataSource.query(
        `
        UPDATE idempotency_keys
        SET status_code = $3, locked_until = NULL, response = $4::jsonb
        WHERE scope = $1 AND key = $2
        `,
        [scope, key, statusCode, JSON.stringify(response ?? null)],
      );
    } catch {
      // Non-fatal bookkeeping failure
    }
  }

  private async releaseLock(scope: string, key: string): Promise<void> {
    try {
      await this.runtime.dataSource.query(
        `DELETE FROM idempotency_keys WHERE scope = $1 AND key = $2 AND status_code IS NULL`,
        [scope, key],
      );
    } catch {
      // Non-fatal
    }
  }
}
