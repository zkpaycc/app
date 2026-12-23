import {
  Catch,
  HttpException,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import {
  API_ERROR_CODES,
  ApiDomainError,
  createLogger,
  generateRequestId,
  hashClientIp,
} from '@app/domain';
import type { NextFunction, Request, Response } from 'express';
import { isIP } from 'node:net';
import type { ZkpayRequest } from './http.types.js';

export const MAX_RAW_BODY_BYTES = 16_384;

/**
 * Cloudflare overwrites `CF-Connecting-IP` on every request, and the load balancer only accepts
 * connections that present Cloudflare's client certificate, so a caller cannot forge it.
 */
function resolveClientIp(req: Request): string {
  const forwarded = req.header('cf-connecting-ip') ?? '';
  return isIP(forwarded) !== 0 ? forwarded : (req.socket.remoteAddress ?? '0.0.0.0');
}

/**
 * Attaches `requestId` (`req_<ULID>`), `clientIp`, and HMAC-SHA256 `clientIpHash` to every request,
 * and sets `X-Request-Id` on the response (`05-backend/README.md`).
 */
export function createRequestContextMiddleware(ipHashPepper: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const zreq = req as ZkpayRequest;
    const reqId = generateRequestId();
    zreq.requestId = reqId;
    zreq.clientIp = resolveClientIp(req);
    zreq.clientIpHash = hashClientIp(ipHashPepper, zreq.clientIp);
    zreq.auth = { kind: 'anonymous' };
    res.setHeader('X-Request-Id', reqId);
    next();
  };
}

/**
 * Global v2 error envelope filter (`API-07`, `API-14`):
 * - Emits `{ error: { code, message, param?, request_id, details? } }` for every non-2xx error.
 * - Sets `Retry-After` on 429 / 503 when `retryAfterSeconds` is present.
 * - Never exposes stack traces, SQL errors, or driver messages on 500s.
 */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = createLogger('api', {
    minLevel: process.env['NODE_ENV'] === 'test' ? 'error' : 'info',
  });

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    if (res.headersSent) {
      return;
    }
    const req = ctx.getRequest<ZkpayRequest>();
    const requestId = req.requestId || generateRequestId();

    if (exception instanceof ApiDomainError) {
      if (exception.retryAfterSeconds !== undefined) {
        res.setHeader('Retry-After', String(exception.retryAfterSeconds));
      }
      res.status(exception.status).json(exception.toEnvelope(requestId));
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      if (status === 413) {
        const err = new ApiDomainError(
          413,
          API_ERROR_CODES.requestTooLarge,
          `Request body exceeds ${String(MAX_RAW_BODY_BYTES)} bytes.`,
        );
        res.status(413).json(err.toEnvelope(requestId));
        return;
      }
      if (status === 404) {
        const err = new ApiDomainError(404, API_ERROR_CODES.notFound, 'Resource not found.');
        res.status(404).json(err.toEnvelope(requestId));
        return;
      }
      if (status === 400) {
        const err = new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'Invalid request payload.',
        );
        res.status(400).json(err.toEnvelope(requestId));
        return;
      }
      const err = new ApiDomainError(status, API_ERROR_CODES.invalidRequest, exception.message);
      res.status(status).json(err.toEnvelope(requestId));
      return;
    }

    // Handle Express body-parser PayloadTooLarge / SyntaxError cleanly
    if (
      typeof exception === 'object' &&
      exception !== null &&
      'type' in exception &&
      (exception as { type?: unknown }).type === 'entity.too.large'
    ) {
      const err = new ApiDomainError(
        413,
        API_ERROR_CODES.requestTooLarge,
        `Request body exceeds ${String(MAX_RAW_BODY_BYTES)} bytes.`,
      );
      res.status(413).json(err.toEnvelope(requestId));
      return;
    }

    if (
      exception instanceof SyntaxError &&
      'status' in exception &&
      (exception as { status?: unknown }).status === 400
    ) {
      const err = new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Malformed JSON request body.',
      );
      res.status(400).json(err.toEnvelope(requestId));
      return;
    }

    if (process.env['NODE_ENV'] !== 'test') {
      this.logger.error('unhandled_api_error', {
        request_id: requestId,
        method: req.method,
        path: req.path,
        error: exception,
      });
    }

    const fallback = new ApiDomainError(
      500,
      API_ERROR_CODES.internalError,
      'An internal error occurred.',
    );
    res.status(500).json(fallback.toEnvelope(requestId));
  }
}
