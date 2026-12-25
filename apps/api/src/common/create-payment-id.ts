import { listOwnerDestinations, type OwnerScope } from '@app/db';
import { API_ERROR_CODES, ApiDomainError, formatUtcSeconds } from '@app/domain';
import { UnsupportedAnchorError } from '@zkpay/core';
import type { Asset, Network } from '@zkpay/registry';
import { AmountError, SdkConfigError } from '@zkpay/sdk';
import { mintId, resolveNetwork } from '@zkpay/sdk/mint';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import type { PaymentTermsInput } from './create-payment-body.js';
import { parseDestinationInput } from './destination-input.js';

const UTC_TIME_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

function findNetwork(input: string, runtime: ApiRuntimeService): Network {
  try {
    return resolveNetwork(runtime.registry.client, input);
  } catch (err) {
    if (!(err instanceof SdkConfigError)) throw err;
    throw new ApiDomainError(400, API_ERROR_CODES.invalidRequest, err.message, {
      param: 'network',
    });
  }
}

function parseQuoteExpiry(input: string): Date {
  const date = new Date(input);
  const isUtcTime = UTC_TIME_RE.test(input) && date.getTime() > 0;
  if (!isUtcTime || formatUtcSeconds(date) !== input) {
    throw new ApiDomainError(
      400,
      API_ERROR_CODES.invalidRequest,
      'quote_expiry must be a UTC time such as "2027-01-31T12:00:00Z".',
      { param: 'quote_expiry' },
    );
  }
  return date;
}

function parseDestinationOn(network: Network, input: string, runtime: ApiRuntimeService): Buffer {
  const parsed = parseDestinationInput(network.family, input, runtime);
  if (input.includes(':') && parsed.network !== network.caip2) {
    throw new ApiDomainError(
      422,
      API_ERROR_CODES.destinationInvalid,
      `destination is on ${parsed.network}, but network is ${network.caip2}.`,
      { param: 'destination' },
    );
  }
  return parsed.rawBytes;
}

/** An account is paid only at a wallet its owner signed for, so a leaked API key cannot redirect money. */
async function findSignedDestination(
  scope: OwnerScope,
  network: Network,
  requested: Buffer | undefined,
  runtime: ApiRuntimeService,
): Promise<Buffer> {
  const signed = (await listOwnerDestinations(runtime.dataSource.manager, scope))
    .filter(({ family, status }) => family === network.family && status === 'active')
    .map(({ destination }) => destination);

  if (requested !== undefined && signed.some((wallet) => wallet.equals(requested))) {
    return requested;
  }
  if (requested === undefined && signed.length > 1) {
    throw new ApiDomainError(
      400,
      API_ERROR_CODES.invalidRequest,
      `Your account has ${String(signed.length)} active wallets for ${network.name}. Say which one with destination.`,
      { param: 'destination' },
    );
  }
  const [only] = signed;
  if (requested === undefined && only !== undefined) return only;

  throw new ApiDomainError(
    422,
    API_ERROR_CODES.destinationNotPinned,
    only === undefined
      ? `Your account has no payout wallet for ${network.name}. Add one in the dashboard first.`
      : 'destination is not one of the payout wallets you signed for in the dashboard.',
    { param: 'destination' },
  );
}

async function resolveDestination(
  terms: PaymentTermsInput,
  network: Network,
  scope: OwnerScope | null,
  runtime: ApiRuntimeService,
): Promise<Buffer> {
  const requested =
    terms.destination === undefined
      ? undefined
      : parseDestinationOn(network, terms.destination, runtime);
  if (scope !== null) return findSignedDestination(scope, network, requested, runtime);
  if (requested !== undefined) return requested;
  throw new ApiDomainError(
    400,
    API_ERROR_CODES.invalidRequest,
    'destination is required without an API key: the wallet that receives the money.',
    { param: 'destination' },
  );
}

/** Only listed assets: any other id could be read as a different asset than the caller meant. */
function findAsset(input: string, network: Network, runtime: ApiRuntimeService): Asset {
  const listed = runtime.registry.client
    .getSnapshot()
    .assets.filter((asset) => asset.network === network.caip2);
  const id = runtime.registry.client.getAsset(input)?.id;
  const found = listed.find(
    (asset) => asset.id === id || asset.symbol.toUpperCase() === input.toUpperCase(),
  );
  if (found !== undefined) return found;
  throw new ApiDomainError(
    422,
    API_ERROR_CODES.assetNotSupported,
    `"${input}" is not supported on ${network.name}. Use one of: ${listed.map(({ symbol }) => symbol).join(', ')}.`,
    { param: 'asset' },
  );
}

function toApiError(err: unknown, network: Network): unknown {
  if (err instanceof UnsupportedAnchorError) {
    return new ApiDomainError(
      422,
      API_ERROR_CODES.networkNotActive,
      `${network.name} is not open for new payments.`,
      { param: 'network' },
    );
  }
  if (err instanceof AmountError) {
    return new ApiDomainError(400, API_ERROR_CODES.invalidRequest, err.message, {
      param: 'amount',
    });
  }
  return err;
}

/** Creates the payment id for a caller that sent plain terms instead of an id of its own. */
export async function createPaymentId(
  terms: PaymentTermsInput,
  scope: OwnerScope | null,
  runtime: ApiRuntimeService,
): Promise<string> {
  const network = findNetwork(terms.network, runtime);
  const asset = findAsset(terms.asset, network, runtime);
  const quoteExpiry =
    terms.quoteExpiry === undefined ? undefined : parseQuoteExpiry(terms.quoteExpiry);
  const destination = await resolveDestination(terms, network, scope, runtime);
  try {
    const { id } = await mintId(
      {
        network: network.caip2,
        asset: asset.id,
        ...(terms.amount !== undefined ? { amount: terms.amount } : {}),
        ...(quoteExpiry !== undefined ? { quoteExpiry } : {}),
      },
      { destination, snapshot: runtime.registry.client.getSnapshot() },
    );
    return id;
  } catch (err) {
    throw toApiError(err, network);
  }
}
