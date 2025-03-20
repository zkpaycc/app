import { ethers, Interface, InterfaceAbi } from 'ethers';
import { ChainConfig } from './config/index.js';

const providers: Record<number, ethers.JsonRpcProvider> = {};

function createRetryProvider(
  rpcUrl: string,
  chainId: number,
  maxRetries = 3,
  initialDelayMs = 500
): ethers.JsonRpcProvider {
  const provider = new ethers.JsonRpcProvider(rpcUrl, chainId, {
    staticNetwork: true,
  });

  // Override the send method to include retry logic
  const originalSend = provider.send.bind(provider);
  provider.send = async (method: string, params: any[]): Promise<any> => {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        // Attempt to send the request
        return await originalSend(method, params);
      } catch (error) {
        lastError = error as Error;

        // Log the error with context
        console.warn(
          `RPC Request Failed - Method: ${method}, Attempt: ${
            attempt + 1
          }/${maxRetries}`,
          error
        );

        // If this was the last attempt, break out of the loop
        if (attempt === maxRetries - 1) break;

        // Calculate exponential backoff delay
        const delayMs = initialDelayMs * Math.pow(2, attempt); // Exponential backoff
        console.log(`Retrying in ${delayMs}ms...`);

        // Wait before retrying
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    // If all retries fail, throw the last error
    throw lastError;
  };

  return provider;
}

export const getProvider = (
  config: ChainConfig,
  maxRetries = 3,
  initialDelayMs = 500
): ethers.JsonRpcProvider => {
  if (!providers[config.chainId]) {
    providers[config.chainId] = createRetryProvider(
      config.httpRPC,
      config.chainId,
      maxRetries,
      initialDelayMs
    );
  }

  return providers[config.chainId];
};

export const constructContract = (
  config: ChainConfig,
  address: string,
  abi: Interface | InterfaceAbi
): ethers.Contract => {
  return new ethers.Contract(address, abi, getProvider(config));
};
