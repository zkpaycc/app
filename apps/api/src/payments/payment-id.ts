import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import { IdError, decodeId, digest as digestOf, type DecodedId } from '@zkpay/core';

export function digestOfPaymentId(id: string, param = 'id'): Buffer {
  try {
    return Buffer.from(digestOf(decodeId(id).payload));
  } catch (error) {
    const reason = error instanceof IdError ? error.code : 'ID_FORMAT';
    throw new ApiDomainError(
      400,
      API_ERROR_CODES.invalidId,
      `${param} must be the whole id of a payment, which starts with "zkpay1".`,
      { param, details: { reason } },
    );
  }
}

export function decodeNewId(id: string): DecodedId {
  try {
    return decodeId(id);
  } catch (error) {
    if (!(error instanceof IdError)) throw error;
    throw new ApiDomainError(400, API_ERROR_CODES.invalidId, error.message, {
      param: 'id',
      details: { reason: error.code },
    });
  }
}
