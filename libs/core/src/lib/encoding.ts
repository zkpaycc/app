import { Buffer } from 'buffer';

export type Contract = { chainId: number; target: string; salt: string };

export const encode = (contract: Contract): string => {
  const cleanAddress = normalizeHex(contract.target, 64);
  const cleanSalt = normalizeHex(contract.salt, 16);

  const chainIdBuffer = Buffer.alloc(4);
  chainIdBuffer.writeUInt32BE(contract.chainId);

  const addressBuffer = Buffer.from(cleanAddress, 'hex');

  const saltBuffer = Buffer.alloc(8);
  saltBuffer.writeBigUInt64BE(BigInt(`0x${cleanSalt}`));

  const combined = Buffer.concat([chainIdBuffer, addressBuffer, saltBuffer]);

  return combined.toString('base64').replace(/=+$/, '');
};

export const decode = (encoded: string): Contract => {
  let paddedEncoded = encoded;
  while (paddedEncoded.length % 4 !== 0) {
    paddedEncoded += '=';
  }

  const combined = Buffer.from(paddedEncoded, 'base64');

  if (combined.length < 12) {
    throw new Error(
      'Invalid encoded data: too short to contain chainId and salt'
    );
  }

  const chainId = combined.readUInt32BE(0);
  const addressBuffer = combined.subarray(4, combined.length - 8);
  const saltBuffer = combined.subarray(combined.length - 8);
  const address = addressBuffer.toString('hex') || '0';

  const salt = saltBuffer.readBigUInt64BE(0).toString(16);

  return {
    chainId,
    target: `0x${address}`,
    salt: `0x${salt}`,
  };
};

const normalizeHex = (input: string, maxLength: number): string => {
  const cleanInput = input.startsWith('0x') ? input.slice(2) : input;
  if (!cleanInput.match(/^[0-9a-fA-F]{1,}$/) || cleanInput.length > maxLength) {
    throw new Error(
      `${input} must be a hexadecimal string up to ${maxLength / 2} bytes`
    );
  }

  return cleanInput;
};
