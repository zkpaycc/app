import type { AnyFamilyAdapter } from '@zkpay/core';
import type { BackendFamilySpec } from './contract.js';
import { eip155FamilySpec } from './eip155.js';
import { getProtocolFallback } from './fallbacks.js';
import { FamilyList } from './family-list.js';
import { solanaFamilySpec } from './solana.js';
import { suiFamilySpec } from './sui.js';

export * from './contract.js';
export { FamilyList, getProtocolFallback };

export const FAMILY_SPECS = new FamilyList<BackendFamilySpec>({
  eip155: eip155FamilySpec,
  solana: solanaFamilySpec,
  sui: suiFamilySpec,
});

export function familyFromNetwork(network: string): string {
  const idx = network.indexOf(':');
  return idx > 0 ? network.slice(0, idx) : network;
}

export function getFamilySpecForNetwork(network: string): BackendFamilySpec | undefined {
  return FAMILY_SPECS.get(familyFromNetwork(network));
}

export function getFamilySdkAdapters(): readonly AnyFamilyAdapter[] {
  return FAMILY_SPECS.all().map(({ sdkAdapter }) => sdkAdapter);
}

export function canonicalTxHashForNetwork(network: string, txHash: string): string {
  const isCaseInsensitive = getFamilySpecForNetwork(network)?.txHashCaseInsensitive === true;
  return isCaseInsensitive ? txHash.toLowerCase() : txHash;
}

/** Gives an address the form in which `payments.watch_address` holds it. */
export function canonicalWatchAddressForFamily(family: string, address: string): string {
  const isCaseInsensitive = FAMILY_SPECS.get(family)?.addressCaseInsensitive === true;
  return isCaseInsensitive ? address.toLowerCase() : address;
}

/** Takes an address, a CAIP-10 account or a CAIP-19 asset. */
export function formatDisplayIdentifierForNetwork(network: string, value: string): string {
  return getFamilySpecForNetwork(network)?.formatDisplayIdentifier?.(value) ?? value;
}

/** Gives a CAIP-19 id the form in which rows hold it. */
export function canonicalizeAssetFilter(asset: string): string {
  return getFamilySpecForNetwork(asset)?.canonicalizeAssetFilter?.(asset) ?? asset;
}

export function depositByteLengthForFamily(family: string): number {
  const rules = FAMILY_SPECS.get(family) ?? getProtocolFallback(family);
  return rules?.depositByteLength ?? 32;
}
