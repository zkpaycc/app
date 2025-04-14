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

export type SupportedVM = {
  type: string;
  chains: ChainConfig[];
};

export type AppConfig = {
  version: number;
  vm: SupportedVM[];
};

export const configs: readonly AppConfig[] = Object.freeze(configData);
export const config = [...configs].sort((a, b) => b.version - a.version)[0];
// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
export const evmConfig = config.vm.find((vm) => vm.type === 'evm')!;
export const getChainConfig = (chainId: number) => evmConfig.chains.find((chain) => chain.chainId === chainId);
export const getChainConfigOrThrow = (chainId: number): ChainConfig => {
  const chainConfig = getChainConfig(chainId);
  if (!chainConfig) {
      throw new Error(`Chain ${chainId} is not in the supported list: ${evmConfig.chains.map(c => c.chainId)}!`);
  }

  return chainConfig;
}

export const getChainConfigForVersion = (version: number, chainId: number) => {
  const config = [...configs].find((c) => c.version === version);
  if (!config) {
    return undefined;
  }
  const vm = config.vm.find((vm) => vm.type === 'evm');
  return vm?.chains?.find((chain) => chain.chainId === chainId);
}
