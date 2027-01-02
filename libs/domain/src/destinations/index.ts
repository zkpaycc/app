import type { AnyFamilyAdapter } from '@zkpay/core';
import type { Network } from '@zkpay/registry';
import { FAMILY_SPECS, type DestinationValidationIssue } from '../families/index.js';

export type { DestinationValidationIssue };

export interface DestinationToValidate {
  readonly destination: Uint8Array;
  readonly network: Network;
  readonly adapter: AnyFamilyAdapter;
  readonly reader: unknown;
}

export type DestinationValidation =
  | { readonly status: 'accepted'; readonly warnings: readonly DestinationValidationIssue[] }
  | { readonly status: 'refused'; readonly refusal: DestinationValidationIssue }
  | { readonly status: 'unread'; readonly network: string };

export async function validateDestination({
  destination,
  network,
  adapter,
  reader,
}: DestinationToValidate): Promise<DestinationValidation> {
  if (reader === undefined) return { status: 'unread', network: network.caip2 };

  const networkRef = networkRefOf(network);
  const spec = FAMILY_SPECS.get(network.family);
  const check = await adapter.checkDestination(destination, networkRef, reader);
  if (check.status === 'refused') {
    const refusal = spec?.formatDestinationRefusal?.(check.code) ?? {
      code: 'destination_invalid',
      reason: check.code,
      message: `This wallet cannot be paid on ${network.name} (${check.code}).`,
    };
    return { status: 'refused', refusal };
  }
  if (check.status === 'unchecked' && check.reason === 'reader-failed') {
    return { status: 'unread', network: network.caip2 };
  }

  const address = adapter.formatAddress(destination, networkRef);
  const warnings = await spec?.checkDestinationWarnings?.({
    address,
    network: network.caip2,
    reader,
    check,
  });
  return { status: 'accepted', warnings: warnings ?? [] };
}

export function networkRefOf({ networkRef }: Network): Uint8Array {
  return Buffer.from(networkRef.replace(/^0x/i, ''), 'hex');
}
