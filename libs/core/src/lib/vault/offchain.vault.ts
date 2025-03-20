import { getChainConfigOrThrow } from '../config/index.js';
import { ethers } from 'ethers';

const CREATE2_PREFIX = '0xff';

export const computeForwarderAddress = (
  chainId: number,
  destination: string,
  salt: number | bigint
): string => {
  const config = getChainConfigOrThrow(chainId);

  const factoryAddress = predictDeterministicAddress(
    config.contract,
    ethers.zeroPadValue(ethers.toBeHex(destination), 32),
    computeBytecodeHash(config.masterFactoryContract)
  );

  return predictDeterministicAddress(
    factoryAddress,
    salt,
    computeBytecodeHash(config.masterForwarderContract)
  );
};

const predictDeterministicAddress = (
  deployerAddress: string,
  salt: number | bigint | string,
  bytecodeHash: string
): string => {
  const deployer = ethers.getAddress(deployerAddress);
  const saltBytes = normalizeSalt(salt);

  // Zero-pad inputs to their respective lengths
  const prefix = ethers.zeroPadValue(CREATE2_PREFIX, 1); // 1 byte
  const deployerPadded = ethers.zeroPadValue(deployer, 20); // 20 bytes

  // Concatenate the inputs
  const concatenated = ethers.solidityPacked(
    ['bytes1', 'address', 'bytes32', 'bytes32'],
    [prefix, deployerPadded, saltBytes, bytecodeHash]
  );

  const hash = ethers.keccak256(concatenated);

  return ethers.getAddress(hash.slice(-40));
};

const normalizeSalt = (salt: number | bigint | string): string => {
  if (typeof salt === 'number' || typeof salt === 'bigint') {
    return ethers.zeroPadValue(ethers.toBeHex(salt), 32);
  } else if (ethers.isHexString(salt)) {
    return ethers.zeroPadValue(salt, 32);
  }

  throw new Error('Invalid salt: Must be a number, bigint, or hex string');
};

const generateProxyBytecode = (masterContract: string): string => {
  // Prefix for the minimal proxy bytecode
  const prefix = '0x3d602d80600a3d3981f3363d3d373d3d3d363d73';

  // Suffix for the minimal proxy bytecode
  const suffix = '0x5af43d82803e903d91602b57fd5bf3';

  // Normalize and validate the masterContract address
  const normalizedAddress = ethers.getAddress(masterContract);

  // Convert the address to a 20-byte hexadecimal string
  const addressBytes = ethers.zeroPadValue(normalizedAddress, 20);

  return prefix + addressBytes.slice(2) + suffix.slice(2);
};

const computeBytecodeHash = (masterContract: string): string => {
  const bytecode = generateProxyBytecode(masterContract);

  return ethers.keccak256(bytecode);
};
