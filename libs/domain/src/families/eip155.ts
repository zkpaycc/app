import { DESTINATION_REFUSAL_CODES } from '@zkpay/core';
import {
  eip155Adapter,
  formatEip55Address,
  parseEip55Address,
} from '@zkpay/sdk/evm';
import type { BackendFamilySpec } from './contract.js';

const ZERO_EVM_ADDRESS = '0x0000000000000000000000000000000000000000';

const { rejectsNative, isToken } = DESTINATION_REFUSAL_CODES.eip155;
const REFUSAL_MESSAGES: Readonly<Partial<Record<string, string>>> = {
  [rejectsNative]:
    'This address refused a test payment of 1 wei, so the contract could never forward native coin to it. Use an address that accepts the native coin.',
  [isToken]:
    'This address is a token contract, and nobody could take the money out of it again. Use the address of a wallet.',
};

function normalizeEvmAddressPreservingZero(addr: string): string {
  if (addr.toLowerCase() === ZERO_EVM_ADDRESS) {
    return ZERO_EVM_ADDRESS;
  }
  return formatEip55Address(parseEip55Address(addr));
}

function normalizeEvmDisplayString(value: string): string {
  const caip10 = /^(eip155:[0-9]+:)(0x[0-9a-fA-F]{40})$/.exec(value);
  if (caip10?.[1] !== undefined && caip10[2] !== undefined) {
    return `${caip10[1]}${normalizeEvmAddressPreservingZero(caip10[2])}`;
  }
  const caip19 = /^(eip155:[0-9]+\/erc20:)(0x[0-9a-fA-F]{40})$/.exec(value);
  if (caip19?.[1] !== undefined && caip19[2] !== undefined) {
    return `${caip19[1]}${normalizeEvmAddressPreservingZero(caip19[2])}`;
  }
  if (/^0x[0-9a-fA-F]{40}$/.test(value)) {
    return normalizeEvmAddressPreservingZero(value);
  }
  return value;
}

export const eip155FamilySpec: BackendFamilySpec = {
  family: 'eip155',
  sdkAdapter: eip155Adapter,
  depositByteLength: 20,
  addressCaseInsensitive: true,
  txHashCaseInsensitive: true,
  capabilities: {
    sharedWatchSetAcrossNetworks: true,
  },

  canonicalAccountAddress(input: string): string {
    const raw = parseEip55Address(input);
    return `0x${Buffer.from(raw).toString('hex')}`;
  },

  formatAccountDisplay(stored: string): string {
    return formatEip55Address(parseEip55Address(stored));
  },

  formatRawBytes(raw: Uint8Array): string {
    if (raw.length === 20) {
      return formatEip55Address(raw);
    }
    return `0x${Buffer.from(raw).toString('hex')}`;
  },

  formatDisplayIdentifier(value: string): string {
    return normalizeEvmDisplayString(value);
  },

  canonicalizeAssetFilter(asset: string): string {
    const m = /^(eip155:[0-9]+\/erc20:)(0x[0-9a-fA-F]{40})$/.exec(asset);
    if (m?.[1] !== undefined && m[2] !== undefined) {
      return `${m[1]}${m[2].toLowerCase()}`;
    }
    return asset;
  },

  formatDestinationRefusal(code: string) {
    const message = REFUSAL_MESSAGES[code];
    return message === undefined ? undefined : { code, message };
  },
};
