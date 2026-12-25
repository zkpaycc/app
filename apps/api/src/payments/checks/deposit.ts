import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import { AddressError, type AnyFamilyAdapter } from '@zkpay/core';
import { invalidRequest } from '../../common/input.js';
import type { PaymentSource } from '../../schemas/create-payment.js';

export function assertSameDeposit(
  source: PaymentSource,
  ours: Uint8Array,
  adapter: AnyFamilyAdapter,
): void {
  if (!('id' in source) || source.depositAddress === undefined) return;
  if (Buffer.from(parseDeposit(source.depositAddress, adapter)).equals(ours)) return;
  throw new ApiDomainError(
    409,
    API_ERROR_CODES.depositMismatch,
    'deposit_address is not the payment address of this id. Do not show it to your customer.',
    { param: 'deposit_address' },
  );
}

function parseDeposit(address: string, adapter: AnyFamilyAdapter): Uint8Array {
  try {
    return adapter.parseAddress(address);
  } catch (error) {
    if (!(error instanceof AddressError)) throw error;
    throw invalidRequest(error.message, 'deposit_address');
  }
}
