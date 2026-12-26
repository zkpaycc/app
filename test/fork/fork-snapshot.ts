import { getSnapshot, type Asset, type Snapshot } from '@zkpay/registry';
import { schemeConstants } from '@zkpay/sdk/evm';
import type { Address } from 'viem';
import type { AnvilChain } from './anvil-chain.js';

const FINAL_ONCE_ANOTHER_BLOCK_FOLLOWS = { kind: 'tag', value: 'safe', reorgWindow: 16 };

export function buildForkSnapshot(
  chains: readonly AnvilChain[],
  extraAssets: readonly Asset[],
): Snapshot {
  const { networks, schemeDeployments, assets, ...rest } = getSnapshot();
  const { factory } = schemeConstants();
  const chainOf = new Map(chains.map((chain) => [chain.network, chain]));
  return {
    ...rest,
    networks: networks.map((network) => {
      const chain = chainOf.get(network.caip2);
      if (chain === undefined) return network;
      const eip7708Logs = chain.hardfork === 'amsterdam' ? 0 : null;
      return {
        ...network,
        finality: FINAL_ONCE_ANOTHER_BLOCK_FOLLOWS,
        capabilities: { ...network.capabilities, eip7708Logs },
      };
    }),
    schemeDeployments: schemeDeployments.map((deployment) =>
      chainOf.has(deployment.caip2)
        ? { ...deployment, status: 'active', anchor: factory }
        : deployment,
    ),
    assets: [...assets, ...extraAssets],
  };
}

export function listedToken(network: string, contract: Address, symbol: string): Asset {
  return {
    id: `${network}/erc20:${contract.toLowerCase()}`,
    network,
    standard: 'erc20',
    contract,
    symbol,
    name: symbol,
    decimals: 6,
    sweepThreshold: '1000000',
  };
}
