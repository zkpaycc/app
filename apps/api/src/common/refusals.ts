import type { OwnerScope } from '@app/db';
import { API_ERROR_CODES, ApiDomainError } from '@app/domain';

export function unauthorized(message: string): ApiDomainError {
  return new ApiDomainError(401, API_ERROR_CODES.unauthorized, message);
}

export function forbidden(
  message: string,
  details?: Readonly<Record<string, unknown>>,
): ApiDomainError {
  return new ApiDomainError(
    403,
    API_ERROR_CODES.forbidden,
    message,
    details === undefined ? {} : { details },
  );
}

export function assertOwnMode({ testMode }: OwnerScope, livemode: boolean | undefined): void {
  if (testMode === null || livemode !== testMode) return;
  const [own, other] = testMode ? ['test', 'mainnet'] : ['live', 'testnet'];
  throw forbidden(`This is a ${own} key, which has nothing to do with ${other} payments.`, {
    reason: 'key_mode_mismatch',
  });
}

export function unprocessable(
  code: string,
  message: string,
  param: string,
  details?: Readonly<Record<string, unknown>>,
): ApiDomainError {
  return new ApiDomainError(
    422,
    code,
    message,
    details === undefined ? { param } : { param, details },
  );
}

export function noMerchant(): ApiDomainError {
  return new ApiDomainError(
    403,
    API_ERROR_CODES.noMerchant,
    'This wallet has no merchant account. Create one in the dashboard.',
  );
}

export function notFound(what: string, param?: string): ApiDomainError {
  return new ApiDomainError(
    404,
    API_ERROR_CODES.notFound,
    `${what} not found.`,
    param === undefined ? {} : { param },
  );
}

export function unavailable(cause: unknown): ApiDomainError {
  return new ApiDomainError(
    503,
    API_ERROR_CODES.serviceUnavailable,
    'zkpay cannot answer this right now. Try again in a few seconds.',
    { retryAfterSeconds: 5, cause },
  );
}

export async function failClosed<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw unavailable(error);
  }
}
