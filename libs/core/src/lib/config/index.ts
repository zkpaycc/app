import configData from './config.json' with { type: 'json' };

export type ChainConfig = {
  chainId: number;
  name: string;
  contract: string;
  masterFactoryContract: string;
  masterForwarderContract: string;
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
