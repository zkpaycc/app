import {
  formatSuiAddress,
  parseSuiAddress,
  suiAdapter,
} from '@zkpay/family-sui';
import type { BackendFamilySpec } from './contract.js';

export const suiFamilySpec: BackendFamilySpec = {
  family: 'sui',
  sdkAdapter: suiAdapter,
  depositByteLength: 32,
  addressCaseInsensitive: true,
  txHashCaseInsensitive: false,
  capabilities: {
    sharedWatchSetAcrossNetworks: false,
    supportsReusableNative: true,
    requiresFirstSweepActivityHold: false,
    supportsWrongNetworkRecovery: false,
  },

  canonicalAccountAddress(input: string): string {
    const raw = parseSuiAddress(input);
    return formatSuiAddress(raw);
  },

  formatAccountDisplay(stored: string): string {
    return stored;
  },

  formatRawBytes(raw: Uint8Array): string {
    if (raw.length === 32) {
      return formatSuiAddress(raw);
    }
    return `0x${Buffer.from(raw).toString('hex')}`;
  },
};
