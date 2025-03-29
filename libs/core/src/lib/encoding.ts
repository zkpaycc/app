import bs58 from 'bs58';
import { ethers } from 'ethers';

export enum ContractType {
  Sweep = 1,
}

export enum VirtualMachine {
  EVM = 1,
}

export type Contract = {
  version: number;
  vm: VirtualMachine;
  chainId: number;
  type: ContractType;
  target: string;
  salt: string;
};

const MAX_1BYTE_VALUE = 0xff;
const MAX_CHAIN_ID = 0xffffffff;
const ADDRESS_MAX_BYTES = 32;
const SALT_BYTES = 8;

export const CURRENT_VERSION = 1;

export const encode = (contract: Contract): string => {
  if (contract.version > MAX_1BYTE_VALUE || contract.version < 0) {
    throw new Error(`Version must be between 0 and ${MAX_1BYTE_VALUE}`);
  }

  if (
    contract.vm > MAX_1BYTE_VALUE ||
    contract.vm < 0 ||
    !Object.values(VirtualMachine).includes(contract.vm)
  ) {
    throw new Error(`Invalid VM: ${contract.vm}`);
  }

  if (contract.chainId > MAX_CHAIN_ID || contract.chainId < 0) {
    throw new Error(`Chain ID must be between 0 and ${MAX_CHAIN_ID}`);
  }

  if (
    contract.type > MAX_1BYTE_VALUE ||
    contract.type < 0 ||
    !Object.values(ContractType).includes(contract.type)
  ) {
    throw new Error(`Invalid contract type: ${contract.type}`);
  }

  // Normalize and validate target and salt
  const cleanAddress = normalizeHex(contract.target, ADDRESS_MAX_BYTES * 2);
  const cleanSalt = normalizeHex(contract.salt, SALT_BYTES * 2).padStart(
    SALT_BYTES * 2,
    '0'
  );

  // Prepare components
  const versionArray = new Uint8Array([contract.version]);
  const vmArray = new Uint8Array([contract.vm]);
  const chainIdArray = new Uint8Array(4);
  new DataView(chainIdArray.buffer).setUint32(0, contract.chainId, false);
  const typeArray = new Uint8Array([contract.type]);
  const addressArray = ethers.getBytes(`0x${cleanAddress}`);
  const saltArray = new Uint8Array(SALT_BYTES);
  new DataView(saltArray.buffer).setBigUint64(
    0,
    BigInt(`0x${cleanSalt}`),
    false
  );

  // Combine in order: version, vm, chainId, type, target, salt
  const combined = new Uint8Array([
    ...versionArray,
    ...vmArray,
    ...chainIdArray,
    ...typeArray,
    ...addressArray,
    ...saltArray,
  ]);

  return bs58.encode(combined);
};

export const decode = (encoded: string): Contract => {
  const combined = bs58.decode(encoded);

  // Minimum length: version(1) + vm(1) + chainId(4) + type(1) + salt(8) = 15
  if (combined.length < 15) {
    throw new Error('Encoded data too short');
  }

  const dataView = new DataView(
    combined.buffer,
    combined.byteOffset,
    combined.byteLength
  );

  // Extract components
  const version = combined[0];
  const vmValue = combined[1]; // version(1) = offset 1

  // Validate vm is a valid VM
  if (!Object.values(VirtualMachine).includes(vmValue)) {
    throw new Error(`Invalid VM decoded: ${vmValue}`);
  }
  const vm = vmValue as VirtualMachine;

  const chainId = dataView.getUint32(2, false); // version(1) + vm(1) = offset 2
  const typeValue = combined[6]; // version(1) + vm(1) + chainId(4) = offset 6

  // Validate type is a valid ContractType
  if (!Object.values(ContractType).includes(typeValue)) {
    throw new Error(`Invalid contract type decoded: ${typeValue}`);
  }
  const type = typeValue as ContractType;

  const saltStart = combined.length - SALT_BYTES;
  const addressArray = combined.slice(7, saltStart); // version(1) + vm(1) + chainId(4) + type(1) = offset 7

  if (addressArray.length > ADDRESS_MAX_BYTES) {
    throw new Error(`Target address exceeds ${ADDRESS_MAX_BYTES} bytes`);
  }

  // Read salt as 8 bytes at the end
  const saltValue = dataView.getBigUint64(saltStart, false);
  const address = ethers.hexlify(addressArray);
  const salt = saltValue.toString(16).padStart(2, '0');

  return {
    version,
    vm,
    chainId,
    type,
    target: address,
    salt: `0x${salt}`,
  };
};

const normalizeHex = (input: string, maxLength: number): string => {
  const cleanInput = input.startsWith('0x') ? input.slice(2) : input;
  if (!cleanInput.match(/^[0-9a-fA-F]+$/) || cleanInput.length > maxLength) {
    throw new Error(
      `${input} must be a valid hex string up to ${maxLength / 2} bytes`
    );
  }
  return cleanInput.toLowerCase();
};
