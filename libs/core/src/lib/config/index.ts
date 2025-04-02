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

export type RPC = {
  ws: string;
  http: string;
}

export type ChainConfig = {
  chainId: number;
  name: string;
  confirmations: number;
  blockInterval: number;
  rpc: RPC;
  explorer: Explorer;
  currency: string;
  decimals: number;
  contract: string;
  erc20Tokens: ERC20Token[]
};

export type AppConfig = {
  chains: ChainConfig[];
};

export const config: AppConfig = Object.freeze(configData);
export const getChainConfig = (chainId: number) => config.chains.find((chain) => chain.chainId === chainId);
export const getChainConfigOrThrow = (chainId: number): ChainConfig => {
  const chainConfig = getChainConfig(chainId);
  if (!chainConfig) {
      throw new Error(`Chain ${chainId} is not in the supported list: ${config.chains.map(c => c.chainId)}!`);
  }

  return chainConfig;
}
