import type { Hex } from 'viem';
import { callJsonRpc } from '../json-rpc.js';
import type { ChainFamilyDriver } from './contract.js';
import { createPoolEip155Reader } from './eip155-reader.js';
import { eip155Auth } from './eip155-sign-in.js';
import { getEip155Transaction } from './eip155-transaction.js';

export const eip155ChainFamily: ChainFamilyDriver = {
  family: 'eip155',
  auth: eip155Auth,
  createReader: createPoolEip155Reader,
  getTransaction: getEip155Transaction,

  async servesOtherNetwork(provider, { networkRef }, signal) {
    const chainId = await callJsonRpc<Hex>(provider, 'eth_chainId', [], signal);
    return BigInt(chainId) !== BigInt(networkRef);
  },
};
