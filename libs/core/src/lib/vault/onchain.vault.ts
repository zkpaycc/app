import { decode } from '../encoding.js';
import { getChainConfigOrThrow } from '../config/index.js';
import { constructContract } from '../evm/provider.js';

const CONTRACT_ABI = [
  'function computeForwarderAddress(address destination, uint256 salt) external view returns (address)',
];

export const computeAddressOnChain = async (id: string): Promise<string> => {
  const { chainId, target, salt } = decode(id);
  const config = getChainConfigOrThrow(chainId);

  return constructContract(
    chainId,
    config.contract,
    CONTRACT_ABI
  ).computeForwarderAddress(target, salt);
};
