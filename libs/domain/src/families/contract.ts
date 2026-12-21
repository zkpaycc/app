import type { AnyFamilyAdapter, Deposit } from '@zkpay/core';
import type { RegistryClient } from '@zkpay/registry';

/**
 * Canonical list of built-in backend families implemented in `zkpay/app`.
 *
 * Adding a new built-in family here makes TypeScript enforce exhaustive entries in every
 * `PerFamily<...>` registry across `@app/domain`, `@app/chain`, `@app/monitor`, `@app/signing`,
 * and `@app/sweeper`.
 */
export const BACKEND_FAMILIES = ['eip155', 'solana', 'sui'] as const;

export type BackendFamily = (typeof BACKEND_FAMILIES)[number];

/** Compile-time exhaustiveness guard: fails `tsc` unless every `BackendFamily` has an entry. */
export type PerFamily<T extends Readonly<Record<BackendFamily, unknown>>> = T;

export interface FamilyCapabilities {
  /**
   * When `true`, all networks in this family share a single `WatchSetManager` so funds sent to
   * a deposit address on the wrong chain within the same family are automatically detected (`MON-05`).
   */
  readonly sharedWatchSetAcrossNetworks: boolean;
  /**
   * Whether `reusable` and `per_customer` payment kinds are supported for the family's native coin.
   * (`false` for EVM due to `D-40` CREATE2 first-sweep deploy semantics.)
   */
  readonly supportsReusableNative: boolean;
  /**
   * Whether native-accepting deposits require the `D-40` 30-minute checkout activity hold before
   * first sweep deployment.
   */
  readonly requiresFirstSweepActivityHold: boolean;
  /** Whether the family supports operator-initiated wrong-network receipt recovery (`POST /v2/payments/:key/recover`). */
  readonly supportsWrongNetworkRecovery: boolean;
}

export interface ExtraWatchedAccount {
  readonly address: string;
  readonly kind: 'deposit' | 'ata' | 'jetton_wallet' | 'reference';
  readonly asset: string | null;
}

export interface DestinationValidationIssue {
  readonly code: string;
  readonly message: string;
  readonly reason?: string;
}

/**
 * Pure protocol & policy descriptor for one blockchain family (`@app/domain`).
 * Holds ZERO network I/O, ZERO database access, and ZERO signing keys — safe to import from
 * every process (`api`, `monitor`, `sweeper`, `relay`).
 *
 * To add a new family: implement `BackendFamilySpec` in `libs/domain/src/families/<family>.ts`
 * and register it in `FAMILY_SPECS` (or dynamically via `registerFamilySpec` for tests/plugins).
 */
export interface BackendFamilySpec {
  readonly family: string;
  /** Pure-JS `@zkpay/core` `FamilyAdapter` (address parsing, anchor checks, deposit derivation). */
  readonly sdkAdapter: AnyFamilyAdapter;
  /** Byte length of a derived deposit address (used by DB fixtures & protocol checks). */
  readonly depositByteLength: number;
  /** True when deposit/account addresses compare case-insensitively (e.g. hex addresses). */
  readonly addressCaseInsensitive: boolean;
  /** True when transaction hashes compare case-insensitively (e.g. hex hashes). */
  readonly txHashCaseInsensitive: boolean;
  readonly capabilities: FamilyCapabilities;

  /** Converts a user-supplied wallet address to the single canonical stored form for DB/auth. */
  canonicalAccountAddress(input: string): string;
  /** Formats a canonical stored wallet address in the family's human display form. */
  formatAccountDisplay(stored: string): string;
  /** Formats raw protocol address bytes into the family's canonical display string. */
  formatRawBytes(raw: Uint8Array): string;
  /** Optional display normalizer for CAIP-10 / CAIP-19 / bare addresses in API & webhook projections. */
  formatDisplayIdentifier?(value: string): string;
  /** Optional canonicalizer for CAIP-19 asset filter strings against stored DB values. */
  canonicalizeAssetFilter?(asset: string): string;
  /** Optional family-specific check verifying a decoded ID's asset term bytes match a registry asset (e.g. Solana SPL vs Token-2022 byte 0). */
  matchesRegistryAsset?(
    assetTerm: Uint8Array,
    regAsset: { readonly standard: string; readonly contract: string | null; readonly tokenProgram?: string },
  ): boolean;
  /** Optional additional accounts to watch alongside the deposit address (e.g. Solana ATAs & digest ref). */
  extraWatchedAccounts?(params: {
    readonly digestBytes: Buffer;
    readonly network: string;
    readonly deposit: Deposit;
  }): readonly ExtraWatchedAccount[];
  /** Returns the prefund request reason when a payment requires operator pre-funding, or `null`. */
  prefundReason?(params: {
    readonly asset: string;
    readonly network: string;
    readonly registry: RegistryClient;
  }): string | null;
  /** Maps a family `checkDestination` refusal code to a user-facing validation issue. */
  formatDestinationRefusal?(code: string): DestinationValidationIssue;
  /** Optional non-blocking destination warnings (e.g. Solana 0-lamport rent warning). */
  checkDestinationWarnings?(params: {
    readonly address: string;
    readonly network: string;
    readonly reader: unknown;
  }): Promise<readonly DestinationValidationIssue[]>;
}
