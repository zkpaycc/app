import { decode } from '../encoding.js';
import { getChainConfigOrThrow } from '../config/index.js';
import { constructContract } from '../evm/provider.js';
import { ABI } from './contract.js';

export const computeAddressOnChain = async (id: string): Promise<string> => {
  const { chainId, target, salt } = decode(id);
  const config = getChainConfigOrThrow(chainId);

  return constructContract(
    chainId,
    config.contract,
    ABI
  ).computeForwarderAddress(target, salt);
};
