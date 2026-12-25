import type { SolanaReader } from '@zkpay/core';
import { createSolanaRpcReader } from '@zkpay/sdk/solana';
import type { RpcProviderPool } from '../provider-pool.js';

export function createPoolSolanaReader(pool: RpcProviderPool): SolanaReader {
  const ask = <T>(
    method: keyof SolanaReader,
    call: (reader: SolanaReader) => Promise<T>,
  ): Promise<T> =>
    pool.read(
      method,
      { methodClass: 'block', requireTransport: 'json-rpc' },
      ({ url, headers }, signal) => {
        const send: typeof fetch = (input, init) =>
          fetch(input, {
            ...init,
            signal,
            headers: { 'content-type': 'application/json', ...headers },
          });
        return call(createSolanaRpcReader(url, { fetch: send }));
      },
    );
  return {
    getGenesisHash: () => ask('getGenesisHash', (reader) => reader.getGenesisHash()),
    getAccountInfo: (address) => ask('getAccountInfo', (reader) => reader.getAccountInfo(address)),
    getBalance: (address) => ask('getBalance', (reader) => reader.getBalance(address)),
    getTokenAccountBalance: (tokenAccount) =>
      ask('getTokenAccountBalance', (reader) => reader.getTokenAccountBalance(tokenAccount)),
    getSignaturesForAddress: (address, options) =>
      ask('getSignaturesForAddress', (reader) => reader.getSignaturesForAddress(address, options)),
  };
}
