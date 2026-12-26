import { FAMILY_SPECS } from '@app/domain';
import { toCaip19, type DecodedId } from '@zkpay/core';
import type { Asset, Network, RegistryClient } from '@zkpay/registry';

export function findListedAsset(
  { fields, terms: { asset: token } }: DecodedId,
  { caip2, family }: Network,
  registry: RegistryClient,
): Asset | undefined {
  if (token === undefined) return findNativeCoin(caip2, registry);
  const caip19 = toCaip19(family, fields.networkRef, token, registry.getSuiNetworkRefMap());
  const asset = caip19 === undefined ? undefined : registry.getAsset(caip19);
  if (asset === undefined) return undefined;
  const isSameToken = FAMILY_SPECS.get(family)?.matchesRegistryAsset?.(token, asset) !== false;
  return isSameToken ? asset : undefined;
}

export function findNativeCoin(network: string, registry: RegistryClient): Asset | undefined {
  return registry
    .getSnapshot()
    .assets.find((asset) => asset.network === network && asset.standard === 'native');
}
