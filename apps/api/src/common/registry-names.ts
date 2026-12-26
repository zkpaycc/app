import { canonicalizeAssetFilter } from '@app/domain';
import type { Network } from '@zkpay/registry';
import { SdkConfigError } from '@zkpay/sdk';
import { resolveNetwork } from '@zkpay/sdk/mint';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { invalidRequest } from './input.js';

export function findNetwork(name: string, { registry }: ApiRuntimeService): Network {
  try {
    return resolveNetwork(registry.client, name);
  } catch (error) {
    if (!(error instanceof SdkConfigError)) throw error;
    throw invalidRequest(error.message, 'network');
  }
}

/** An id does not have to be listed, because unlisted tokens arrive too. */
export function findAssetIds(
  name: string,
  network: string | undefined,
  { registry }: ApiRuntimeService,
): string[] {
  const [chain, token] = name.split('/');
  if (token !== undefined) {
    if (registry.client.getNetwork(chain ?? '') !== undefined) return [canonicalizeAssetFilter(name)];
    throw invalidRequest(`zkpay does not know the network of the asset "${name}".`, 'asset');
  }

  const found = registry.client
    .getSnapshot()
    .assets.filter((asset) => asset.symbol.toUpperCase() === name.toUpperCase())
    .filter((asset) => network === undefined || asset.network === network);
  if (found.length > 0) return found.map(({ id }) => id);
  throw invalidRequest(
    `zkpay does not know the asset "${name}"${network === undefined ? '' : ` on ${network}`}.`,
    'asset',
  );
}
