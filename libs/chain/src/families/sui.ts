import { chainIdentifierToNetworkRef, createSuiGraphqlReader } from '@zkpay/sdk/sui';
import type { ChainFamilyDriver } from './contract.js';
import { readSuiChainId } from './sui-grpc.js';
import { createPoolSuiReader, isGraphqlProvider, isGraphqlUrl, needsNoKey } from './sui-reader.js';
import { suiAuth } from './sui-sign-in.js';
import { getSuiTransaction } from './sui-transaction.js';

export const suiChainFamily: ChainFamilyDriver = {
  family: 'sui',
  auth: suiAuth,
  createReader: createPoolSuiReader,
  getTransaction: getSuiTransaction,

  async servesOtherNetwork(provider, { networkRef }, signal) {
    const chainId = isGraphqlProvider(provider)
      ? await createSuiGraphqlReader(provider.url).chainIdentifier()
      : await readSuiChainId(provider, signal);
    return Buffer.from(chainIdentifierToNetworkRef(chainId)).toString('hex') !== networkRef.slice(2);
  },

  inferPublicRpcTransport: (url) => (isGraphqlUrl(url) ? 'graphql' : 'grpc'),

  findConfigProblem: (providers) =>
    providers.some(needsNoKey)
      ? undefined
      : 'needs a provider without a key or another header, because objects are read without any',
};
