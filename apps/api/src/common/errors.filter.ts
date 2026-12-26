import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import { isDatabaseOutage } from '@app/db';
import { API_ERROR_CODES, ApiDomainError, createLogger } from '@app/domain';
import type { Response } from 'express';
import type { ZkpayRequest } from './http.types.js';
import { unavailable } from './refusals.js';

export const MAX_BODY_BYTES = 16_384;

const logger = createLogger('api');

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    if (res.headersSent) return;

    const { requestId, method, path } = http.getRequest<ZkpayRequest>();
    const error = toDomainError(exception);
    if (error.status >= 500) {
      logger.error('request_failed', {
        request_id: requestId,
        method,
        path,
        code: error.code,
        error: exception instanceof ApiDomainError ? exception.cause : exception,
      });
    }
    if (error.retryAfterSeconds !== undefined) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds));
    }
    res.status(error.status).json(error.toEnvelope(requestId));
  }
}

function toDomainError(exception: unknown): ApiDomainError {
  if (exception instanceof ApiDomainError) return exception;
  if (isDatabaseOutage(exception)) return unavailable(exception);
  const status = exception instanceof HttpException ? exception.getStatus() : 500;
  if (status === 404) {
    return new ApiDomainError(404, API_ERROR_CODES.notFound, 'There is no such route.');
  }
  if (status === 413) {
    return new ApiDomainError(
      413,
      API_ERROR_CODES.requestTooLarge,
      `The body has more than ${String(MAX_BODY_BYTES)} bytes.`,
    );
  }
  if (status < 500) {
    return new ApiDomainError(status, API_ERROR_CODES.invalidRequest, 'The body is not valid JSON.');
  }
  return new ApiDomainError(500, API_ERROR_CODES.internalError, 'Something went wrong on our side.');
}
