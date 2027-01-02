import type { Eip155Reader } from '@zkpay/chains/evm';
import { bytesToHex, hexToBytes, isHex, numberToHex, type Hex } from 'viem';
import type { RpcProviderPool } from '../provider-pool.js';

type StateOverride = NonNullable<Parameters<Eip155Reader['call']>[0]['stateOverride']>;

export function createPoolEip155Reader(pool: RpcProviderPool): Eip155Reader {
  const askForHex = (method: string, params: readonly unknown[]): Promise<Hex> =>
    pool.jsonRpc(method, params, { methodClass: 'block' }, requireHex);
  return {
    async getCode(address) {
      return hexToBytes(await askForHex('eth_getCode', [address, 'latest']));
    },
    async getBalance(address) {
      return BigInt(await askForHex('eth_getBalance', [address, 'latest']));
    },
    async call({ to, data, stateOverride }) {
      const overrides = stateOverride === undefined ? [] : [toRpcOverride(stateOverride)];
      const call = { to, data: bytesToHex(data) };
      return hexToBytes(await askForHex('eth_call', [call, 'latest', ...overrides]));
    },
  };
}

function requireHex(answer: unknown): Hex {
  if (!isHex(answer)) throw new Error('The node did not answer in hex');
  return answer;
}

function toRpcOverride(override: StateOverride): object {
  return Object.fromEntries(
    Object.entries(override).map(([address, { balance, code }]) => [
      address,
      {
        ...(balance === undefined ? {} : { balance: numberToHex(balance) }),
        ...(code === undefined ? {} : { code: bytesToHex(code) }),
      },
    ]),
  );
}
