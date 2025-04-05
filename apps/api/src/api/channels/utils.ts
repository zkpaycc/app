import {
  Contract,
  ContractType,
  encode as coreEncode,
  CURRENT_VERSION,
  VirtualMachine,
} from '@zkpay/core';
import { ethers } from 'ethers';
import { Channel } from '../../models';

export const rawEncode = (
  contract: Omit<Contract, 'version' | 'vm' | 'type'>
): string =>
  coreEncode({
    version: CURRENT_VERSION,
    vm: VirtualMachine.EVM,
    chainId: contract.chainId,
    type: ContractType.Sweep,
    target: contract.target,
    salt: contract.salt,
  });

export const encode = (channel: Channel): string =>
  coreEncode({
    version: CURRENT_VERSION,
    vm: VirtualMachine.EVM,
    chainId: channel.chainId,
    type: ContractType.Sweep,
    target: channel.targetAddress,
    salt: ethers.toBeHex(channel.id),
  });
