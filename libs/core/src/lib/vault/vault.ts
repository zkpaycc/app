import { Signer } from 'ethers';
import { getChainConfigOrThrow } from '../config/index.js';
import { decode } from '../encoding.js';
import { constructContract, getProvider } from '../evm/provider.js';

const contractABI = [
  'function computeForwarderAddress(address destination, uint256 salt) external view returns (address)',
  'function collect(address destination, uint256 salt, address[] calldata tokens) external',
];

const erc20ABI = ['function balanceOf(address owner) view returns (uint256)'];

export class Vault {
  constructor(private readonly signer?: Signer) {}

  computeAddress(id: string): Promise<string> {
    const { chainId, target, salt } = decode(id);
    const config = getChainConfigOrThrow(chainId);

    return constructContract(
      chainId,
      config.contract,
      contractABI
    ).computeForwarderAddress(target, salt);
  }

  async collect(id: string, tokens: string[]) {
    if (!this.signer) {
      throw new Error(`Signer required to pay fee for blockchain transaction!`);
    }

    const vaultAddress = await this.computeAddress(id);
    const { chainId, target, salt } = decode(id);
    const balance = await this.getBalance(chainId, vaultAddress, tokens[0]);
    // ignore if on-chain balance is 0
    if (balance <= 0) {
      throw new Error(`Vault ${vaultAddress} does not have any funds!`);
    }

    const chain = getChainConfigOrThrow(chainId);
    const contract = constructContract(
      chainId,
      chain.contract,
      contractABI,
      this.signer
    );

    return await contract.collect(target, salt, tokens);
  }

  private async getBalance(
    chainId: number,
    address: string,
    tokenAddress?: string
  ): Promise<bigint> {
    if (!tokenAddress) {
      return getProvider(chainId).getBalance(address);
    }

    return constructContract(chainId, tokenAddress, erc20ABI).balanceOf(
      address
    );
  }
}
