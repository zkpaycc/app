import { Signer } from 'ethers';
import { getChainConfigOrThrow } from '../config/index.js';
import { Contract, decode } from '../encoding.js';
import { constructContract, getProvider } from '../evm/provider.js';
import { ABI } from './contract.js';

const erc20ABI = ['function balanceOf(address owner) view returns (uint256)'];

type SweepRequest = {
  id: string;
  tokens: string[];
};

export class Vault {
  constructor(private readonly signer?: Signer) {}

  computeAddress(id: string): Promise<string> {
    const { chainId, target, salt } = decode(id);
    const config = getChainConfigOrThrow(chainId);

    return constructContract(
      chainId,
      config.contract,
      ABI
    ).computeForwarderAddress(target, salt);
  }

  async sweep(rawRequest: SweepRequest, waitForTx = false) {
    if (!this.signer) {
      throw new Error(`Signer required to pay fee for blockchain transaction!`);
    }

    const request = this.normalize(rawRequest);
    const { valid, vaultAddress } = await this.isValidToSweep(request);
    if (!valid) {
      throw new Error(`Vault ${vaultAddress} does not have any funds!`);
    }

    const chain = getChainConfigOrThrow(request.chainId);
    const contract = constructContract(
      request.chainId,
      chain.contract,
      ABI,
      this.signer
    );

    const { target, salt, tokens } = request;
    const tx = await contract.sweep(target, salt, tokens);
    if (waitForTx) {
      await tx.wait();
    }

    return tx;
  }

  async batchSweep(rawRequests: SweepRequest[], waitForTx = false) {
    if (!this.signer) {
      throw new Error(`Signer required to pay fee for blockchain transaction!`);
    }

    const requests = rawRequests.map(this.normalize);
    const isSameChainId = requests.every(
      (r, _, arr) => r.chainId === arr[0].chainId
    );

    if (!isSameChainId) {
      throw new Error(
        `BatchSweep can only perform on same chainId! ${JSON.stringify(
          rawRequests
        )}`
      );
    }

    const requestsToProcess = await this.filterValidRequests(requests);

    if (requestsToProcess.length <= 0) {
      throw new Error(
        `No valid request to process! ${JSON.stringify(rawRequests)}`
      );
    }

    const chainId = requests[0].chainId;
    const chain = getChainConfigOrThrow(chainId);
    const contract = constructContract(
      chainId,
      chain.contract,
      ABI,
      this.signer
    );

    const params = requestsToProcess.map((r) => ({
      destination: r.target,
      salt: r.salt,
      tokens: r.tokens,
    }));
    const tx = await contract.batchSweep(params);
    if (waitForTx) {
      await tx.wait();
    }

    return tx;
  }

  private async filterValidRequests(requests: (SweepRequest & Contract)[]) {
    const requestsToProcess = [];
    for (const request of requests) {
      const { valid, vaultAddress } = await this.isValidToSweep(request);
      if (valid) {
        requestsToProcess.push(request);
      } else {
        console.warn(
          `[batchSweep] ${vaultAddress} does not have any funds, skip!`
        );
      }
    }

    return requestsToProcess;
  }

  private normalize(request: SweepRequest): SweepRequest & Contract {
    return { ...request, ...decode(request.id) };
  }

  private async isValidToSweep(request: SweepRequest & Contract) {
    const vaultAddress = await this.computeAddress(request.id);
    const balance = await this.getBalance(
      request.chainId,
      vaultAddress,
      request.tokens[0]
    );
    return { valid: balance > 0, vaultAddress };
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
