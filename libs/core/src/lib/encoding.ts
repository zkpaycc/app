import bs58 from 'bs58';
import { ethers } from 'ethers';

export type Contract = { chainId: number; target: string; salt: string };

export const encode = (contract: Contract): string => {
  if (contract.chainId > 0xffffffff)
    throw new Error('Chain ID exceeds 32-bit limit');
  const cleanAddress = normalizeHex(contract.target, 64); // Up to 32 bytes
  const cleanSalt = normalizeHex(contract.salt, 16).padStart(16, '0'); // 8 bytes

  const chainIdArray = new Uint8Array(4);
  new DataView(chainIdArray.buffer).setUint32(0, contract.chainId, false);

  const addressArray = ethers.getBytes(`0x${cleanAddress}`);
  const saltArray = new Uint8Array(8);
  new DataView(saltArray.buffer).setBigUint64(
    0,
    BigInt(`0x${cleanSalt}`),
    false
  );

  const combined = new Uint8Array([
    ...chainIdArray,
    ...addressArray,
    ...saltArray,
  ]);
  return bs58.encode(combined);
};

export const decode = (encoded: string): Contract => {
  const combined = bs58.decode(encoded);
  if (combined.length < 12) {
    throw new Error('Encoded data too short');
  }

  const chainId = new DataView(combined.buffer, 0, 4).getUint32(0, false);
  const saltStart = combined.length - 8;
  const addressArray = combined.slice(4, saltStart);
  const saltArray = combined.slice(saltStart);

  if (addressArray.length > 32) {
    throw new Error('Target address exceeds 32 bytes');
  }

  const address = ethers.hexlify(addressArray);
  const salt = new DataView(saltArray.buffer, 0, 8)
    .getBigUint64(0, false)
    .toString(16)
    .padStart(2, '0');

  return { chainId, target: address, salt: `0x${salt}` };
};

const normalizeHex = (input: string, maxLength: number): string => {
  const cleanInput = input.startsWith('0x') ? input.slice(2) : input;
  if (!cleanInput.match(/^[0-9a-fA-F]+$/) || cleanInput.length > maxLength) {
    throw new Error(
      `${input} must be a valid hex string up to ${maxLength / 2} bytes`
    );
  }
  return cleanInput;
};
