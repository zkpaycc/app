import { DESTINATION_REFUSAL_CODES, parseCaip10, parseCaip19 } from '@zkpay/core';
import {
  EVM_ZERO_ADDRESS,
  eip155Adapter,
  formatEip55Address,
  parseEip55Address,
} from '@zkpay/chains/evm';
import type { BackendFamilySpec } from './contract.js';

const { rejectsNative, isToken } = DESTINATION_REFUSAL_CODES;
const REFUSAL_MESSAGES: Readonly<Partial<Record<string, string>>> = {
  [rejectsNative]:
    'This address refused a test payment of 1 wei, so the contract could never forward native coin to it. Use an address that accepts the native coin.',
  [isToken]:
    'This address is a token contract, and nobody could take the money out of it again. Use the address of a wallet.',
};

function normalizeEvmAddressPreservingZero(addr: string): string {
  if (addr.toLowerCase() === EVM_ZERO_ADDRESS) {
    return EVM_ZERO_ADDRESS;
  }
  return formatEip55Address(parseEip55Address(addr));
}

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const CHAIN_ID_RE = /^[0-9]+$/;

function normalizeEvmDisplayString(value: string): string {
  const caip19 = parseCaip19(value);
  if (
    caip19 !== null &&
    caip19.family === 'eip155' &&
    CHAIN_ID_RE.test(caip19.reference) &&
    caip19.namespace === 'erc20' &&
    EVM_ADDRESS_RE.test(caip19.assetRef)
  ) {
    return `${caip19.chain}/erc20:${normalizeEvmAddressPreservingZero(caip19.assetRef)}`;
  }
  const caip10 = parseCaip10(value);
  if (
    caip10 !== null &&
    caip10.family === 'eip155' &&
    CHAIN_ID_RE.test(caip10.reference) &&
    EVM_ADDRESS_RE.test(caip10.address)
  ) {
    return `${caip10.chain}:${normalizeEvmAddressPreservingZero(caip10.address)}`;
  }
  if (EVM_ADDRESS_RE.test(value)) {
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
    const caip19 = parseCaip19(asset);
    if (
      caip19 !== null &&
      caip19.family === 'eip155' &&
      CHAIN_ID_RE.test(caip19.reference) &&
      caip19.namespace === 'erc20' &&
      EVM_ADDRESS_RE.test(caip19.assetRef)
    ) {
      return `${caip19.chain}/erc20:${caip19.assetRef.toLowerCase()}`;
    }
    return asset;
  },

  formatDestinationRefusal(code: string) {
    const message = REFUSAL_MESSAGES[code];
    return message === undefined ? undefined : { code, message };
  },
};
