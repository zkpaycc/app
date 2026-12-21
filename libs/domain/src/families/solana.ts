import type { SolanaReader } from '@zkpay/core';
import {
  TOKEN_2022_PROGRAM_ID,
  computeFreshDestinationMinimum,
  formatSolanaAddress,
  parseSolanaAddress,
  solanaAdapter,
} from '@zkpay/family-solana';
import type { BackendFamilySpec, ExtraWatchedAccount } from './contract.js';

export const solanaFamilySpec: BackendFamilySpec = {
  family: 'solana',
  sdkAdapter: solanaAdapter,
  depositByteLength: 32,
  addressCaseInsensitive: false,
  txHashCaseInsensitive: false,
  capabilities: {
    sharedWatchSetAcrossNetworks: false,
    supportsReusableNative: true,
    requiresFirstSweepActivityHold: false,
    supportsWrongNetworkRecovery: false,
  },

  canonicalAccountAddress(input: string): string {
    const raw = parseSolanaAddress(input);
    return formatSolanaAddress(raw);
  },

  formatAccountDisplay(stored: string): string {
    return stored;
  },

  formatRawBytes(raw: Uint8Array): string {
    if (raw.length === 32) {
      return formatSolanaAddress(raw);
    }
    return `0x${Buffer.from(raw).toString('hex')}`;
  },

  matchesRegistryAsset(assetTerm, regAsset): boolean {
    if (assetTerm.length !== 33) return false;
    const isToken2022Reg =
      regAsset.standard === 'token-2022' || regAsset.tokenProgram === TOKEN_2022_PROGRAM_ID;
    const termByte = assetTerm[0];
    return isToken2022Reg ? termByte === 0x01 : termByte === 0x00;
  },

  extraWatchedAccounts({ digestBytes, deposit }): readonly ExtraWatchedAccount[] {
    const accounts: ExtraWatchedAccount[] = [
      {
        address: formatSolanaAddress(digestBytes),
        kind: 'reference',
        asset: null,
      },
    ];
    const tokenAccounts = deposit.extras.tokenAccounts;
    if (tokenAccounts !== undefined) {
      for (const [assetCaip19, ataAddr] of Object.entries(tokenAccounts)) {
        accounts.push({
          address: ataAddr,
          kind: 'ata',
          asset: assetCaip19,
        });
      }
    }
    return accounts;
  },

  prefundReason({ asset, registry }): string | null {
    const regAsset = registry.getAsset(asset);
    if (regAsset !== undefined) {
      return regAsset.standard === 'native' || regAsset.contract === null ? null : 'solana_ata';
    }
    return asset.includes('/slip44:') ? null : 'solana_ata';
  },

  async checkDestinationWarnings({ address, reader }) {
    try {
      const info = await (reader as SolanaReader).getAccountInfo(address);
      if (info === null || info.lamports === 0n) {
        const minLamports = computeFreshDestinationMinimum(2_575n);
        return [
          {
            code: 'solana_unfunded_destination',
            message: `Destination currently holds 0 lamports: the first native SOL payment must cover at least ${minLamports.toString(10)} lamports so the sweep leaves the destination rent-exempt (D-119).`,
          },
        ];
      }
    } catch {
      // Non-blocking warning read
    }
    return [];
  },
};
