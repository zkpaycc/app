import { base58 } from '@scure/base';
import { callJsonRpc } from '../json-rpc.js';
import type { ChainFamilyDriver } from './contract.js';
import { createPoolSolanaReader } from './solana-reader.js';
import { solanaAuth } from './solana-sign-in.js';
import { getSolanaTransaction } from './solana-transaction.js';

export const solanaChainFamily: ChainFamilyDriver = {
  family: 'solana',
  auth: solanaAuth,
  createReader: createPoolSolanaReader,
  getTransaction: getSolanaTransaction,

  async servesOtherNetwork(provider, { networkRef }, signal) {
    // Yellowstone has no call that names its chain.
    if (provider.transport === 'grpc') return false;
    const genesisHash = await callJsonRpc<string>(provider, 'getGenesisHash', [], signal);
    return Buffer.from(base58.decode(genesisHash)).toString('hex') !== networkRef.slice(2);
  },
};
