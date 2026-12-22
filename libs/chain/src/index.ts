import { getChainFamily } from './families/index.js';
import { loadRpcConfig, type RpcConfigFile } from './provider-pool.js';

export * from './families/index.js';
export * from './families/sui-grpc.js';
export * from './provider-pool.js';
export * from './registry.js';

export function resolveRpcConfigForNetworks(options: {
  readonly rpcConfigJson?: string;
  readonly rpcConfigPath?: string;
  readonly enabledNetworks?: readonly string[];
}): RpcConfigFile | undefined {
  return loadRpcConfig({
    ...options,
    resolveTransport: (caip2, url) => {
      const family = caip2.split(':')[0] ?? '';
      return getChainFamily(family)?.inferPublicRpcTransport?.(url);
    },
  });
}
