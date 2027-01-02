import { createSuiGraphqlReader, type SuiReader } from '@zkpay/chains/sui';
import { createSuiGrpcReader } from '@zkpay/chains/sui/grpc';
import { getPublicRpcs, isSuiGraphqlUrl } from '@zkpay/registry/public-rpcs';
import type { RpcProviderPool } from '../provider-pool.js';
import type { ProviderEntry } from '../rpc-config.js';

/** The readers of the SDK send no headers, so a provider with a key cannot serve them. */
export const needsNoKey = ({ headers }: ProviderEntry): boolean => headers === undefined;

export function createPoolSuiReader(pool: RpcProviderPool): SuiReader {
  const ask = <T>(method: keyof SuiReader, call: (reader: SuiReader) => Promise<T>): Promise<T> =>
    pool.read(method, { methodClass: 'block', isSuitable: needsNoKey }, (provider) =>
      call(createReader(pool, provider)),
    );
  return {
    chainIdentifier: () => ask('chainIdentifier', (reader) => reader.chainIdentifier()),
    getPublishTransaction: (packageId) =>
      ask('getPublishTransaction', (reader) => reader.getPublishTransaction(packageId)),
    getObject: (id) => ask('getObject', (reader) => reader.getObject(id)),
    getBalance: (owner, coinType) =>
      ask('getBalance', (reader) => reader.getBalance(owner, coinType)),
    listCoins: (owner, coinType) => ask('listCoins', (reader) => reader.listCoins(owner, coinType)),
  };
}

export function isGraphqlProvider({ transport, url }: ProviderEntry): boolean {
  return transport === undefined ? isSuiGraphqlUrl(url) : transport === 'graphql';
}

function createReader(pool: RpcProviderPool, provider: ProviderEntry): SuiReader {
  if (isGraphqlProvider(provider)) return createSuiGraphqlReader(provider.url);
  const historyUrl = findHistoryUrl(pool);
  return createSuiGrpcReader(provider.url, {
    network: isTestnet(pool) ? 'testnet' : 'mainnet',
    ...(historyUrl === undefined ? {} : { historyUrl }),
  });
}

function isTestnet({ network }: RpcProviderPool): boolean {
  return network.endsWith(':testnet');
}

/** A full node prunes the transaction that published the package. A GraphQL server still has it. */
function findHistoryUrl(pool: RpcProviderPool): string | undefined {
  const configured = pool.providers.find(
    (provider) => isGraphqlProvider(provider) && needsNoKey(provider),
  );
  if (configured !== undefined) return configured.url;
  return isTestnet(pool) ? getPublicRpcs(pool.network, { transport: 'graphql' })[0] : undefined;
}
