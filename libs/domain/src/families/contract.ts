import type { AnyFamilyAdapter, DestinationCheck } from '@zkpay/core';

export const BACKEND_FAMILIES = ['eip155', 'solana', 'sui'] as const;

export type BackendFamily = (typeof BACKEND_FAMILIES)[number];

export interface FamilyCapabilities {
  readonly sharedWatchSetAcrossNetworks: boolean;
}

export interface DestinationValidationIssue {
  readonly code: string;
  readonly message: string;
  readonly reason?: string;
}

export interface BackendFamilySpec {
  readonly family: string;
  readonly sdkAdapter: AnyFamilyAdapter;
  readonly depositByteLength: number;
  readonly addressCaseInsensitive: boolean;
  readonly txHashCaseInsensitive: boolean;
  readonly capabilities: FamilyCapabilities;

  canonicalAccountAddress(input: string): string;
  formatAccountDisplay(stored: string): string;
  formatRawBytes(raw: Uint8Array): string;
  formatDisplayIdentifier?(value: string): string;
  canonicalizeAssetFilter?(asset: string): string;
  matchesRegistryAsset?(
    assetTerm: Uint8Array,
    regAsset: {
      readonly standard: string;
      readonly contract: string | null;
      readonly tokenProgram?: string;
    },
  ): boolean;
  formatDestinationRefusal?(code: string): DestinationValidationIssue | undefined;
  checkDestinationWarnings?(params: {
    readonly address: string;
    readonly network: string;
    readonly reader: unknown;
    readonly check: DestinationCheck;
  }): Promise<readonly DestinationValidationIssue[]>;
}
