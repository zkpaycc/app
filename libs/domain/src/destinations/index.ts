import {
  FAMILY_CODES,
  createAdapterSet,
  type AnyFamilyAdapter,
  type SolanaReader,
} from '@zkpay/core';
import { eip155Adapter } from '@zkpay/family-evm';
import {
  computeFreshDestinationMinimum,
  solanaAdapter,
} from '@zkpay/family-solana';
import { suiAdapter } from '@zkpay/family-sui';
import type { RegistryClient } from '@zkpay/registry';

export interface DestinationValidationIssue {
  readonly code: string;
  readonly message: string;
  readonly reason?: string;
}

export interface DestinationValidationResult {
  readonly valid: boolean;
  readonly readerFailed: boolean;
  readonly errors: readonly DestinationValidationIssue[];
  readonly warnings: readonly DestinationValidationIssue[];
  readonly payableAssets: readonly string[];
}

const DEFAULT_ADAPTERS: readonly AnyFamilyAdapter[] = [
  eip155Adapter,
  solanaAdapter,
  suiAdapter,
];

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
 * runs the family adapter's address parsing + live `checkDestination` probe and checks requested
 * assets against the loaded registry snapshot.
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

  const adapterSet = createAdapterSet(params.adapters ?? DEFAULT_ADAPTERS);
  const familyCode = (FAMILY_CODES as Readonly<Record<string, number>>)[net.family];
  const adapter = familyCode !== undefined ? adapterSet.getByCode(familyCode) : undefined;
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

  // 2. Run D-111 live destination check when a reader is provided
  let readerFailed = false;
  if (params.reader !== undefined) {
    const netRefBytes = hexToBytes(net.networkRef);
    const check = await adapter.checkDestination(destBytes, netRefBytes, params.reader);
    if (check.status === 'refused') {
      if (net.family === 'eip155') {
        errors.push({
          code: check.code,
          message:
            'This address refused a 1 wei test payment, so native coin sent to a deposit for it could never leave. Use an address that accepts the native coin.',
        });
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

    // Solana fresh-destination 0-lamport rent warning (`D-119`, `05-backend/README.md`)
    if (errors.length === 0 && !readerFailed && net.family === 'solana') {
      try {
        const info = await (params.reader as SolanaReader).getAccountInfo(addrText);
        if (info === null || info.lamports === 0n) {
          const minLamports = computeFreshDestinationMinimum(2_575n);
          warnings.push({
            code: 'solana_unfunded_destination',
            message: `Destination currently holds 0 lamports: the first native SOL payment must cover at least ${minLamports.toString(10)} lamports so the sweep leaves the destination rent-exempt (D-119).`,
          });
        }
      } catch {
        // Non-blocking warning read
      }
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
