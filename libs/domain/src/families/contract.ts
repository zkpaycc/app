import type { AnyFamilyAdapter } from '@zkpay/core';

/** `tsc` asks every `FamilyList` for an entry when a name is added here. */
export const BACKEND_FAMILIES = ['eip155', 'solana', 'sui'] as const;

export type BackendFamily = (typeof BACKEND_FAMILIES)[number];

export interface FamilyCapabilities {
  /**
   * A deposit address is the same on every network of the family, so a mainnet is also searched for
   * the payments of the other mainnets, and a testnet for those of the other testnets.
   */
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

  /** The one form in which rows hold a wallet address. */
  canonicalAccountAddress(input: string): string;
  formatAccountDisplay(stored: string): string;
  formatRawBytes(raw: Uint8Array): string;
  /** Takes an address, a CAIP-10 account or a CAIP-19 asset. */
  formatDisplayIdentifier?(value: string): string;
  canonicalizeAssetFilter?(asset: string): string;
  /** For a family whose ids say more about a token than its address, as Solana's name its program. */
  matchesRegistryAsset?(
    assetTerm: Uint8Array,
    regAsset: {
      readonly standard: string;
      readonly contract: string | null;
      readonly tokenProgram?: string;
    },
  ): boolean;
  formatDestinationRefusal?(code: string): DestinationValidationIssue;
  checkDestinationWarnings?(params: {
    readonly address: string;
    readonly network: string;
    readonly reader: unknown;
  }): Promise<readonly DestinationValidationIssue[]>;
}
