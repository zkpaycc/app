import {
  Contract,
  ContractType,
  encode as coreEncode,
  CURRENT_VERSION,
} from '@zkpay/core';
import { ethers } from 'ethers';
import { Channel } from '../models';

export const rawEncode = (
  contract: Omit<Contract, 'version' | 'type'>
): string =>
  coreEncode({
    version: CURRENT_VERSION,
    chainId: contract.chainId,
    type: ContractType.Sweep,
    target: contract.target,
    salt: contract.salt,
  });

export const encode = (channel: Channel): string =>
  coreEncode({
    version: CURRENT_VERSION,
    chainId: channel.chainId,
    type: ContractType.Sweep,
    target: channel.targetAddress,
    salt: ethers.toBeHex(channel.id),
  });
