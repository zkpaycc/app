import { ethers, Interface, InterfaceAbi, Signer } from 'ethers';
import { getChainConfigOrThrow } from '../config/index.js';

const providers: Record<number, ethers.JsonRpcProvider> = {};
export class RetryJsonRpcProvider extends ethers.JsonRpcProvider {
  private maxRetries: number;
  private initialDelayMs: number;

  constructor(
    url: string,
    network: ethers.Networkish,
    maxRetries = 3,
    initialDelayMs = 500
  ) {
    super(url, network, { staticNetwork: true });
    this.maxRetries = maxRetries;
    this.initialDelayMs = initialDelayMs;

    // Bind methods to ensure proper context
    this.send = this.send.bind(this);
  }

  override async send(
    method: string,
    params: Array<any> | Record<string, any>
  ): Promise<any> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      try {
        return await super.send(method, params);
      } catch (error) {
        lastError = error as Error;

        console.warn(
          `RPC Request Failed - Method: ${method}, Attempt: ${attempt + 1}/${
            this.maxRetries
          }`,
          error
        );

        if (attempt === this.maxRetries - 1) {
          console.error(`All retries exhausted for method: ${method}`);
          break;
        }

        const delayMs = this.initialDelayMs * Math.pow(2, attempt); // Exponential backoff
        console.log(`Retrying in ${delayMs}ms...`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    throw lastError;
  }
}

export const getProvider = (
  chainId: number,
  maxRetries = 3,
  initialDelayMs = 500
): ethers.JsonRpcProvider => {
  const config = getChainConfigOrThrow(chainId);

  if (!providers[config.chainId]) {
    providers[config.chainId] = new RetryJsonRpcProvider(
      config.rpc.http,
      config.chainId,
      maxRetries,
      initialDelayMs
    );
  }

  return providers[config.chainId];
};

export const constructContract = (
  chainId: number,
  address: string,
  abi: Interface | InterfaceAbi,
  signer?: Signer
): ethers.Contract => {
  const provider = getProvider(chainId);
  if (signer) {
    return new ethers.Contract(address, abi, signer);
  }
  return new ethers.Contract(address, abi, provider);
};
