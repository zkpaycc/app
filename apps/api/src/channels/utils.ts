import { encode as coreEncode } from '@zkpay/core';
import { ethers } from 'ethers';
import { Channel } from '../models';

export const encode = (channel: Channel): string =>
  coreEncode({
    chainId: channel.chainId,
    target: channel.targetAddress,
    salt: ethers.toBeHex(channel.id),
  });
