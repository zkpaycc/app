import { decode } from '../encoding.js';
import { getChainConfigForVersion } from '../config/index.js';
import { constructContract } from '../evm/provider.js';
import { ABI } from './contract.js';

export const computeAddress = async (id: string): Promise<string> => {
  const { version, chainId, target, salt } = safeDecode(id);

  const config = getChainConfigForVersion(version, chainId);
  if (!config) {
    throw new Error(`${id} is invalid!`);
  }

  return constructContract(
    chainId,
    config.contract,
    ABI
  ).computeForwarderAddress(target, salt);
};

const safeDecode = (id: string) => {
  try {
    return decode(id);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
  } catch (_) {
    throw new Error(`${id} having invalid format!`);
  }
};
