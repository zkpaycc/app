import { chainIdentifierToNetworkRef, createSuiGraphqlReader } from '@zkpay/chains/sui';
import { isSuiGraphqlUrl } from '@zkpay/registry/public-rpcs';
import type { ChainFamilyDriver } from './contract.js';
import { readSuiChainId } from './sui-grpc.js';
import { createPoolSuiReader, isGraphqlProvider, needsNoKey } from './sui-reader.js';
import { suiAuth } from './sui-sign-in.js';

export const suiChainFamily: ChainFamilyDriver = {
  family: 'sui',
  auth: suiAuth,
  createReader: createPoolSuiReader,

  async servesOtherNetwork(provider, { networkRef }, signal) {
    const chainId = isGraphqlProvider(provider)
      ? await createSuiGraphqlReader(provider.url).chainIdentifier()
      : await readSuiChainId(provider, signal);
    return Buffer.from(chainIdentifierToNetworkRef(chainId)).toString('hex') !== networkRef.slice(2);
  },

  inferPublicRpcTransport: (url) => (isSuiGraphqlUrl(url) ? 'graphql' : 'grpc'),

  findConfigProblem: (providers) =>
    providers.some(needsNoKey)
      ? undefined
      : 'needs a provider without a key or another header, because objects are read without any',
};
