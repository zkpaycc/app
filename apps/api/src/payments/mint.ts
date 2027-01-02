import { findActiveWallet, type OwnerScope } from '@app/db';
import { API_ERROR_CODES } from '@app/domain';
import { UnsupportedAnchorError } from '@zkpay/core';
import { isOpen, type Asset, type Network } from '@zkpay/registry';
import { AmountError } from '@zkpay/sdk';
import { anchorFromRegistry, mintId } from '@zkpay/sdk/mint';
import { invalidRequest } from '../common/input.js';
import { unprocessable } from '../common/refusals.js';
import { findNetwork } from '../common/registry-names.js';
import { parseWalletForNetwork } from '../destinations/wallet.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import type { PaymentTerms } from '../schemas/create-payment.js';

interface ResolvedMintTerms {
  readonly network: Network;
  readonly asset: Asset;
  readonly destination: Buffer;
}

async function resolveMintTerms(
  terms: PaymentTerms,
  scope: OwnerScope | null,
  runtime: ApiRuntimeService,
): Promise<ResolvedMintTerms> {
  const network = findNetwork(terms.network, runtime);
  const asset = findAsset(terms.asset, network, runtime);
  const destination =
    terms.destination === undefined
      ? await chooseOwnWallet(network, scope, runtime)
      : parseWalletOn(network, terms.destination, runtime);
  return { network, asset, destination };
}

export async function mintPaymentId(
  terms: PaymentTerms,
  scope: OwnerScope | null,
  runtime: ApiRuntimeService,
): Promise<string> {
  const { network, asset, destination } = await resolveMintTerms(terms, scope, runtime);
  try {
    const snapshot = runtime.registry.client.getSnapshot();
    const openDeployment = snapshot.schemeDeployments
      .filter((d) => d.caip2 === network.caip2 && d.scheme.startsWith(`${network.family}/`) && isOpen(d))
      .toSorted(
        (a, b) =>
          Number(b.scheme.slice(b.scheme.indexOf('/') + 1)) -
          Number(a.scheme.slice(a.scheme.indexOf('/') + 1)),
      )[0];
    const schemeNumber =
      openDeployment === undefined
        ? 1
        : Number(openDeployment.scheme.slice(openDeployment.scheme.indexOf('/') + 1));
    const anchor =
      openDeployment !== undefined && openDeployment.rootId !== undefined
        ? await (async () => {
            const chosen = await runtime.pickSuiRegistry(network.caip2, openDeployment);
            const snapshotWithChosen = {
              ...snapshot,
              schemeDeployments: snapshot.schemeDeployments.map((d) =>
                d.caip2 === network.caip2 && d.scheme === openDeployment.scheme
                  ? { ...d, anchor: chosen, registries: [chosen] as [string] }
                  : d,
              ),
            };
            return anchorFromRegistry(snapshotWithChosen, network.family, schemeNumber, network.caip2);
          })()
        : undefined;
    const { id } = await mintId(
      {
        network: network.caip2,
        asset: asset.id,
        ...(terms.amount === undefined ? {} : { amount: terms.amount }),
        ...(terms.quoteExpiry === undefined ? {} : { quoteExpiry: terms.quoteExpiry }),
      },
      { destination, snapshot, ...(anchor === undefined ? {} : { anchor }) },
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
  return parseWalletForNetwork(network.caip2, address, runtime, {
    network: 'network',
    address: 'destination',
  }).destination;
}

async function chooseOwnWallet(
  { caip2, name }: Network,
  scope: OwnerScope | null,
  { dataSource }: ApiRuntimeService,
): Promise<Buffer> {
  if (scope === null) {
    throw invalidRequest(
      'destination is required without a token: the wallet that receives the money.',
      'destination',
    );
  }
  const wallet = await findActiveWallet(dataSource.manager, scope, caip2);
  if (wallet === null) {
    throw unprocessable(
      API_ERROR_CODES.destinationNotPinned,
      `Your account has no destination for ${name}. Add one in the dashboard first.`,
      'destination',
    );
  }
  return wallet;
}
