import { listActiveWallets, type OwnerScope } from '@app/db';
import { API_ERROR_CODES } from '@app/domain';
import { UnsupportedAnchorError } from '@zkpay/core';
import type { Asset, Network } from '@zkpay/registry';
import { AmountError } from '@zkpay/sdk';
import { mintId } from '@zkpay/sdk/mint';
import { invalidRequest } from '../common/input.js';
import { unprocessable } from '../common/refusals.js';
import { findNetwork } from '../common/registry-names.js';
import { parseWallet } from '../destinations/wallet.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import type { PaymentTerms } from '../schemas/create-payment.js';

export async function mintPaymentId(
  terms: PaymentTerms,
  scope: OwnerScope | null,
  runtime: ApiRuntimeService,
): Promise<string> {
  const network = findNetwork(terms.network, runtime);
  const asset = findAsset(terms.asset, network, runtime);
  const destination =
    terms.destination === undefined
      ? await chooseOwnWallet(network, scope, runtime)
      : parseWalletOn(network, terms.destination, runtime);
  try {
    const { id } = await mintId(
      {
        network: network.caip2,
        asset: asset.id,
        ...(terms.amount === undefined ? {} : { amount: terms.amount }),
        ...(terms.quoteExpiry === undefined ? {} : { quoteExpiry: terms.quoteExpiry }),
      },
      { destination, snapshot: runtime.registry.client.getSnapshot() },
    );
    return id;
  } catch (error) {
    if (error instanceof AmountError) throw invalidRequest(error.message, 'amount');
    if (!(error instanceof UnsupportedAnchorError)) throw error;
    throw unprocessable(
      API_ERROR_CODES.networkNotActive,
      `${network.name} is not open for new payments.`,
      'network',
    );
  }
}

/** Only listed assets: any other id could be read as a different asset than the caller meant. */
function findAsset(name: string, network: Network, { registry }: ApiRuntimeService): Asset {
  const listed = registry.client
    .getSnapshot()
    .assets.filter((asset) => asset.network === network.caip2);
  const id = registry.client.getAsset(name)?.id;
  const found = listed.find(
    (asset) => asset.id === id || asset.symbol.toUpperCase() === name.toUpperCase(),
  );
  if (found !== undefined) return found;
  throw unprocessable(
    API_ERROR_CODES.assetNotSupported,
    `"${name}" is not supported on ${network.name}. Use one of: ${listed.map(({ symbol }) => symbol).join(', ')}.`,
    'asset',
  );
}

function parseWalletOn(network: Network, address: string, runtime: ApiRuntimeService): Buffer {
  const wallet = parseWallet(network.family, address, runtime);
  if (!address.includes(':') || wallet.network === network.caip2) return wallet.destination;
  throw unprocessable(
    API_ERROR_CODES.destinationInvalid,
    `destination is on ${wallet.network}, but network is ${network.caip2}.`,
    'destination',
  );
}

async function chooseOwnWallet(
  { family, name }: Network,
  scope: OwnerScope | null,
  { dataSource }: ApiRuntimeService,
): Promise<Buffer> {
  if (scope === null) {
    throw invalidRequest(
      'destination is required without a token: the wallet that receives the money.',
      'destination',
    );
  }
  const [wallet, ...others] = await listActiveWallets(dataSource.manager, scope, family);
  if (wallet === undefined) {
    throw unprocessable(
      API_ERROR_CODES.destinationNotPinned,
      `Your account has no destination for ${name}. Add one in the dashboard first.`,
      'destination',
    );
  }
  if (others.length === 0) return wallet;
  throw invalidRequest(
    `Your account has ${String(others.length + 1)} active wallets for ${name}. Say which one with destination.`,
    'destination',
  );
}
