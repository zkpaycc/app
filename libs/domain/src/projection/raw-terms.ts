import { decodePayload, encodeTerms } from '@zkpay/core';

/** The bytes of the id itself, as decoding refuses a payload that would encode to others. */
export function extractRawTermsBytes(payload: Uint8Array): Uint8Array {
  return encodeTerms(decodePayload(payload).fields.terms);
}
