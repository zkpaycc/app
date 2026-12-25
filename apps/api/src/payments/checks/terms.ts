import {
  API_ERROR_CODES,
  FAMILY_SPECS,
  PAYMENT_KINDS,
  MAX_RFC3339_EPOCH_SECONDS,
} from '@app/domain';
import { toCaip19, type AnyFamilyAdapter, type DecodedId } from '@zkpay/core';
import type { Asset, Network, RegistryClient } from '@zkpay/registry';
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

export function findListedAsset(
  { fields, terms }: DecodedId,
  { family }: AnyFamilyAdapter,
  { caip2: network }: Network,
  blame: Blame,
  { registry: { client } }: ApiRuntimeService,
): Asset {
  const asset =
    terms.asset === undefined
      ? findNativeCoin(network, client)
      : findToken({ family, networkRef: fields.networkRef, token: terms.asset }, client);
  if (asset?.network === network) return asset;
  throw unprocessable(
    API_ERROR_CODES.assetNotSupported,
    'zkpay does not list this asset on this network. A payment in it works without zkpay, through @zkpay/sdk.',
    blame('asset'),
  );
}

function findNativeCoin(network: string, client: RegistryClient): Asset | undefined {
  return client
    .getSnapshot()
    .assets.find((asset) => asset.network === network && asset.standard === 'native');
}

function findToken(
  { family, networkRef, token }: Record<'networkRef' | 'token', Uint8Array> & { family: string },
  client: RegistryClient,
): Asset | undefined {
  const id = toCaip19(family, networkRef, token, client.getSuiNetworkRefMap());
  const asset = id === undefined ? undefined : client.getAsset(id);
  if (asset === undefined) return undefined;
  const isSameToken = FAMILY_SPECS.get(family)?.matchesRegistryAsset?.(token, asset) !== false;
  return isSameToken ? asset : undefined;
}

export function readQuoteExpiry({ terms: { quoteExpiry } }: DecodedId, blame: Blame): Date | null {
  if (quoteExpiry === undefined) return null;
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
  return new Date(Number(quoteExpiry) * 1_000);
}

export function chooseKind(asked: string | undefined, hasAmount: boolean): string {
  if (asked === undefined) return hasAmount ? 'single' : 'reusable';
  if (!(PAYMENT_KINDS as readonly string[]).includes(asked)) {
    throw unprocessable(
      API_ERROR_CODES.kindNotSupported,
      `kind must be one of: ${PAYMENT_KINDS.join(', ')}.`,
      'kind',
    );
  }
  if (asked === 'single' && !hasAmount) {
    throw unprocessable(
      API_ERROR_CODES.kindNotSupported,
      'A payment of the kind "single" needs an amount.',
      'kind',
    );
  }
  return asked;
}
