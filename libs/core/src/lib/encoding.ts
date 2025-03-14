import { Buffer } from 'buffer';

export type Contract = { chainId: number; target: string; salt: string };

export const encode = (contract: Contract): string => {
  const cleanAddress = contract.target.startsWith('0x')
    ? contract.target.slice(2)
    : contract.target;
  if (!cleanAddress.match(/^[0-9a-fA-F]{1,64}$/)) {
    throw new Error(
      'Invalid address format: must be a hexadecimal string up to 32 bytes'
    );
  }

  const cleanSalt = contract.salt.startsWith('0x')
    ? contract.salt.slice(2)
    : contract.salt;
  if (!cleanSalt.match(/^[0-9a-fA-F]{1,16}$/)) {
    throw new Error(
      'Invalid salt format: must be a hexadecimal string up to 8 bytes'
    );
  }

  const addressBuffer = Buffer.from(cleanAddress, 'hex');

  const chainIdBuffer = Buffer.alloc(4);
  chainIdBuffer.writeUInt32BE(contract.chainId);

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
