import { findListedAsset } from '@app/chain';
import { API_ERROR_CODES, MAX_RFC3339_EPOCH_SECONDS, PAYMENT_KINDS } from '@app/domain';
import type { DecodedId } from '@zkpay/core';
import type { Asset, Network } from '@zkpay/registry';
import { unprocessable } from '../../common/refusals.js';
import type { ApiRuntimeService } from '../../runtime/api-runtime.service.js';
import type { Blame } from '../blame.js';

const SHORTEST_QUOTE_SECONDS = 60n;

export function assertTermsKnown({ payable }: DecodedId): void {
  if (payable) return;
  throw unprocessable(
    API_ERROR_CODES.unknownTerm,
    'This id has a term that zkpay does not know and must not ignore.',
    'id',
  );
}

export function requireListedAsset(
  id: DecodedId,
  network: Network,
  blame: Blame,
  { registry }: ApiRuntimeService,
): Asset {
  const asset = findListedAsset(id, network, registry.client);
  if (asset !== undefined) return asset;
  throw unprocessable(
    API_ERROR_CODES.assetNotSupported,
    'zkpay does not list this asset on this network. A payment in it works without zkpay, through @zkpay/sdk.',
    blame('asset'),
  );
}

export function assertQuoteOpen({ terms: { quoteExpiry } }: DecodedId, blame: Blame): void {
  if (quoteExpiry === undefined) return;
  const now = BigInt(Math.floor(Date.now() / 1_000));
  if (quoteExpiry < now + SHORTEST_QUOTE_SECONDS) {
    throw unprocessable(
      API_ERROR_CODES.quoteExpired,
      `quote_expiry must be at least ${String(SHORTEST_QUOTE_SECONDS)} seconds in the future.`,
      blame('quote_expiry'),
    );
  }
  if (quoteExpiry > MAX_RFC3339_EPOCH_SECONDS) {
    throw unprocessable(
      API_ERROR_CODES.invalidRequest,
      'quote_expiry must be before the year 10000.',
      blame('quote_expiry'),
      { reason: 'quote_expiry_out_of_range' },
    );
  }
}

export function assertKindFits(asked: string | undefined, { terms }: DecodedId): void {
  if (asked === undefined) return;
  if (!(PAYMENT_KINDS as readonly string[]).includes(asked)) {
    throw unprocessable(
      API_ERROR_CODES.kindNotSupported,
      `kind must be one of: ${PAYMENT_KINDS.join(', ')}.`,
      'kind',
    );
  }
  if (asked === 'single' && terms.amount === undefined) {
    throw unprocessable(
      API_ERROR_CODES.kindNotSupported,
      'A payment of the kind "single" needs an amount.',
      'kind',
    );
  }
}
