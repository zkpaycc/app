import { decodeId, type DecodedId } from '@zkpay/core';
import type { RegistryClient } from '@zkpay/registry';
import { SigningPolicyError } from './policy-error.js';

export interface SweepContract {
  readonly family: string;
  readonly network: string;
  readonly anchor: Uint8Array;
}

export function readPaymentIds(
  ids: readonly string[],
  contract: SweepContract,
  registry: RegistryClient,
): DecodedId[] {
  return ids.map((id) => {
    const payment = decode(id);
    const mismatch = mismatchOf(payment, contract, registry);
    if (mismatch !== null) {
      throw new SigningPolicyError(
        `payment_id_${mismatch}_mismatch`,
        `Payment ${id} has another ${mismatch} than the contract on ${contract.network}`,
      );
    }
    return payment;
  });
}

function decode(id: string): DecodedId {
  try {
    return decodeId(id);
  } catch {
    throw new SigningPolicyError('invalid_payment_id', 'A payment id cannot be read');
  }
}

function mismatchOf(
  { familyName, fields }: DecodedId,
  { family, network, anchor }: SweepContract,
  registry: RegistryClient,
): 'family' | 'network' | 'anchor' | null {
  if (familyName !== family || fields.scheme !== 1) return 'family';
  if (registry.getNetworkByRef(family, fields.networkRef)?.caip2 !== network) return 'network';
  return Buffer.from(fields.anchor).equals(anchor) ? null : 'anchor';
}
