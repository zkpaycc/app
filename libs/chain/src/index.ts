import type { WorkerConfig } from '@app/domain';
import { getChainFamily } from './families/index.js';
import { loadRpcConfig, type RpcConfigFile } from './provider-pool.js';

export * from './families/index.js';
export * from './families/sui-grpc.js';
export * from './families/yellowstone/account-filter.js';
export * from './families/yellowstone/client.js';
export type * from './families/yellowstone/transaction.js';
export * from './finality.js';
export * from './json-rpc.js';
export * from './provider-pool.js';
export * from './registry.js';
export * from './rpc-errors.js';

export function resolveRpcConfigForNetworks(
  config: Pick<
    WorkerConfig,
    'RPC_CONFIG_JSON' | 'RPC_CONFIG_PATH' | 'enabledNetworks' | 'providerAuth'
  >,
): RpcConfigFile | undefined {
  return loadRpcConfig({
    rpcConfigJson: config.RPC_CONFIG_JSON,
    rpcConfigPath: config.RPC_CONFIG_PATH,
    enabledNetworks: config.enabledNetworks,
    providerAuth: config.providerAuth,
    resolveTransport: (caip2, url) => {
      const family = caip2.split(':')[0] ?? '';
      return getChainFamily(family)?.inferPublicRpcTransport?.(url);
    },
  });
}
