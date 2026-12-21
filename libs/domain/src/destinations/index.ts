import { createAdapterSet, type AnyFamilyAdapter } from '@zkpay/core';
import type { RegistryClient } from '@zkpay/registry';
import {
  getFamilySdkAdapters,
  getFamilySpec,
  type DestinationValidationIssue,
} from '../families/index.js';

export type { DestinationValidationIssue };

export interface DestinationValidationResult {
  readonly valid: boolean;
  readonly readerFailed: boolean;
  readonly errors: readonly DestinationValidationIssue[];
  readonly warnings: readonly DestinationValidationIssue[];
  readonly payableAssets: readonly string[];
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function stripCaip10Prefix(networkCaip2: string, destinationInput: string): string {
  const prefix = `${networkCaip2}:`;
  if (destinationInput.startsWith(prefix)) {
    return destinationInput.slice(prefix.length);
  }
  return destinationInput;
}

/**
 * Shared destination validation library (`API-04`, `D-111`, `D-140`, `D-154`):
 * runs the family adapter's address parsing + live `checkDestination` probe, delegates family-specific
 * refusal mapping & optional warnings to `BackendFamilySpec`, and checks requested assets against
 * the loaded registry snapshot.
 */
export async function validateDestination(params: {
  readonly network: string;
  readonly destination: string;
  readonly assets: readonly string[];
  readonly registry: RegistryClient;
  readonly reader?: unknown;
  readonly adapters?: readonly AnyFamilyAdapter[];
}): Promise<DestinationValidationResult> {
  const errors: DestinationValidationIssue[] = [];
  const warnings: DestinationValidationIssue[] = [];

  const net = params.registry.getNetwork(params.network);
  if (net === undefined) {
    return {
      valid: false,
      readerFailed: false,
      errors: [{ code: 'network_not_active', message: `Unknown network "${params.network}"` }],
      warnings: [],
      payableAssets: [],
    };
  }

  const familySpec = getFamilySpec(net.family);
  const adapterSet = createAdapterSet(params.adapters ?? getFamilySdkAdapters());
  const adapter = adapterSet.getByFamily(net.family);
  if (adapter === undefined) {
    return {
      valid: false,
      readerFailed: false,
      errors: [{ code: 'unsupported_family', message: `Unsupported family "${net.family}"` }],
      warnings: [],
      payableAssets: [],
    };
  }

  // 1. Parse destination address strictly with the family adapter
  const addrText = stripCaip10Prefix(params.network, params.destination.trim());
  let destBytes: Uint8Array;
  try {
    destBytes = adapter.parseAddress(addrText);
  } catch (err) {
    return {
      valid: false,
      readerFailed: false,
      errors: [
        {
          code: 'destination_invalid',
          message: err instanceof Error ? err.message : 'Invalid destination address',
        },
      ],
      warnings: [],
      payableAssets: [],
    };
  }

  // 2. Run D-111 live destination check + optional family warnings when a reader is provided
  let readerFailed = false;
  if (params.reader !== undefined) {
    const netRefBytes = hexToBytes(net.networkRef);
    const check = await adapter.checkDestination(destBytes, netRefBytes, params.reader);
    if (check.status === 'refused') {
      if (familySpec?.formatDestinationRefusal !== undefined) {
        errors.push(familySpec.formatDestinationRefusal(check.code));
      } else {
        errors.push({
          code: 'destination_invalid',
          reason: check.code,
          message: `Destination refused by ${net.family} policy (${check.code}).`,
        });
      }
    } else if (check.status === 'unchecked' && check.reason === 'reader-failed') {
      readerFailed = true;
    }

    if (
      errors.length === 0 &&
      !readerFailed &&
      familySpec?.checkDestinationWarnings !== undefined
    ) {
      const extraWarnings = await familySpec.checkDestinationWarnings({
        address: addrText,
        network: params.network,
        reader: params.reader,
      });
      warnings.push(...extraWarnings);
    }
  }

  // 3. Resolve requested assets against registry for this network (`D-140`)
  const payableAssets: string[] = [];
  for (const assetId of params.assets) {
    const found = params.registry.getAsset(assetId);
    if (found === undefined || found.network !== params.network) {
      errors.push({
        code: 'asset_not_supported',
        message: `Asset "${assetId}" is not in the official registry for "${params.network}"`,
      });
    } else {
      payableAssets.push(found.id);
    }
  }

  const valid = errors.length === 0 && !readerFailed;
  return {
    valid,
    readerFailed,
    errors,
    warnings,
    payableAssets: valid ? payableAssets : [],
  };
}
