import type { AnyFamilyAdapter } from '@zkpay/core';
import {
  BACKEND_FAMILIES,
  type BackendFamily,
  type BackendFamilySpec,
  type DestinationValidationIssue,
  type ExtraWatchedAccount,
  type FamilyCapabilities,
  type PerFamily,
} from './contract.js';
import { eip155FamilySpec, normalizeEvmDisplayString } from './eip155.js';
import { getProtocolFallback } from './fallbacks.js';
import { solanaFamilySpec } from './solana.js';
import { suiFamilySpec } from './sui.js';

export {
  BACKEND_FAMILIES,
  eip155FamilySpec,
  normalizeEvmDisplayString,
  solanaFamilySpec,
  suiFamilySpec,
  type BackendFamily,
  type BackendFamilySpec,
  type DestinationValidationIssue,
  type ExtraWatchedAccount,
  type FamilyCapabilities,
  type PerFamily,
};

/**
 * Exhaustive compile-time table of built-in backend family specs.
 * Adding a new entry to `BACKEND_FAMILIES` causes `tsc` to require its spec here.
 */
export const BUILTIN_FAMILY_SPECS: PerFamily<Readonly<Record<BackendFamily, BackendFamilySpec>>> =
  Object.freeze({
    eip155: eip155FamilySpec,
    solana: solanaFamilySpec,
    sui: suiFamilySpec,
  });

const dynamicFamilySpecs = new Map<string, BackendFamilySpec>();

/**
 * Registers a custom/extension `BackendFamilySpec` at runtime (for plugin families and
 * extensibility tests). Returns a cleanup callback that restores prior state.
 */
export function registerFamilySpec(spec: BackendFamilySpec): () => void {
  if (spec.family in BUILTIN_FAMILY_SPECS) {
    throw new RangeError(`Cannot override built-in family spec "${spec.family}"`);
  }
  const previous = dynamicFamilySpecs.get(spec.family);
  dynamicFamilySpecs.set(spec.family, spec);
  return () => {
    if (previous === undefined) {
      dynamicFamilySpecs.delete(spec.family);
    } else {
      dynamicFamilySpecs.set(spec.family, previous);
    }
  };
}

/** Extracts the CAIP-2 family namespace prefix (e.g. `'eip155'` from `'eip155:8453'`). */
export function familyFromNetwork(network: string): string {
  const idx = network.indexOf(':');
  return idx > 0 ? network.slice(0, idx) : network;
}

export function getFamilySpec(family: string): BackendFamilySpec | undefined {
  return (
    (BUILTIN_FAMILY_SPECS as Readonly<Record<string, BackendFamilySpec>>)[family] ??
    dynamicFamilySpecs.get(family)
  );
}

export function getFamilySpecForNetwork(network: string): BackendFamilySpec | undefined {
  return getFamilySpec(familyFromNetwork(network));
}

export function hasFamilySpec(family: string): boolean {
  return getFamilySpec(family) !== undefined;
}

export function listFamilySpecs(): readonly BackendFamilySpec[] {
  return [...Object.values(BUILTIN_FAMILY_SPECS), ...dynamicFamilySpecs.values()];
}

export function getFamilySdkAdapters(): readonly AnyFamilyAdapter[] {
  return listFamilySpecs().map((spec) => spec.sdkAdapter);
}

/** Canonicalizes a transaction hash for the given CAIP-2 network according to its family spec. */
export function canonicalTxHashForNetwork(network: string, txHash: string): string {
  const spec = getFamilySpecForNetwork(network);
  if (spec?.txHashCaseInsensitive === true) {
    return txHash.toLowerCase();
  }
  return txHash;
}

/** Canonicalizes a watched deposit/account address for lookup & indexing in `watched_deposits`. */
export function canonicalWatchAddressForFamily(family: string, address: string): string {
  const spec = getFamilySpec(family);
  if (spec?.addressCaseInsensitive === true) {
    return address.toLowerCase();
  }
  return address;
}

/** Formats a CAIP-10 / CAIP-19 / address value for public API & webhook display. */
export function formatDisplayIdentifierForNetwork(network: string, value: string): string {
  const spec = getFamilySpecForNetwork(network);
  if (spec?.formatDisplayIdentifier !== undefined) {
    return spec.formatDisplayIdentifier(value);
  }
  return value;
}

/** Canonicalizes a CAIP-19 asset filter string to match the canonical DB representation. */
export function canonicalizeAssetFilter(asset: string): string {
  const slashIdx = asset.indexOf('/');
  if (slashIdx <= 0) return asset;
  const network = asset.slice(0, slashIdx);
  const spec = getFamilySpecForNetwork(network);
  if (spec?.canonicalizeAssetFilter !== undefined) {
    return spec.canonicalizeAssetFilter(asset);
  }
  return asset;
}

/** Returns the deposit byte length for any built-in, plugin, or reserved protocol family. */
export function depositByteLengthForFamily(family: string): number {
  const spec = getFamilySpec(family);
  if (spec !== undefined) return spec.depositByteLength;
  return getProtocolFallback(family)?.depositByteLength ?? 32;
}

export { getProtocolFallback };
