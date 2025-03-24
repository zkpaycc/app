import configData from './config.json' with { type: 'json' };

export type ERC20Token = {
  currency: string;
  decimals: number;
  contractAddress: string;
}

export type Explorer = {
  url: string;
  type: string;
}

export type ChainConfig = {
  chainId: number;
  name: string;
  wsRPC: string;
  httpRPC: string;
  explorer: Explorer;
  currency: string;
  decimals: number;
  contract: string;
  masterFactoryContract: string;
  masterForwarderContract: string;
  erc20Tokens: ERC20Token[]
};

export type AppConfig = {
  chains: ChainConfig[];
};

export const config: AppConfig = Object.freeze(configData);
export const getChainConfig = (chainId: number) => config.chains.find((chain) => chain.chainId === chainId);
export const getChainConfigOrThrow = (chainId: number): ChainConfig => {
  const config = getChainConfig(chainId);
  if (!config) {
      throw new Error(`Chain ${chainId} is not supported!`);
  }

  return config;
}
