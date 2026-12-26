import type { PaymentSearch } from '@app/db';
import {
  canonicalTxHashForNetwork,
  canonicalWatchAddressForFamily,
  listFamilySpecs,
} from '@app/domain';
import { decodeId, digest as digestOf, parsePaymentRef } from '@zkpay/core';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';

export function parseSearch(text: string, { registry }: ApiRuntimeService): PaymentSearch {
  const name = text.trim();
  return {
    referenceId: name,
    ref: readRef(name),
    digest: readDigest(name),
    addresses: listFamilySpecs().map(({ family }) => ({
      family,
      address: canonicalWatchAddressForFamily(family, name),
    })),
    transactions: registry.client.listNetworks().map(({ caip2 }) => ({
      network: caip2,
      txHash: canonicalTxHashForNetwork(caip2, name),
    })),
  };
}

function readRef(text: string): string | null {
  try {
    return parsePaymentRef(text).replaceAll('-', '');
  } catch {
    return null;
  }
}

function readDigest(text: string): Buffer | null {
  const [, hex] = /^(?:0x)?([0-9a-f]{64})$/i.exec(text) ?? [];
  if (hex !== undefined) return Buffer.from(hex, 'hex');
  try {
    return Buffer.from(digestOf(decodeId(text).payload));
  } catch {
    return null;
  }
}
