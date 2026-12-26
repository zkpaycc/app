import { numberToHex } from 'viem';
import { startGraphqlServer } from './graphql-server.js';
import { startJsonRpcServer, type JsonRpcTestServer } from './json-rpc-server.js';
import { providerAt, rpcConfigOf } from './provider-at.js';

export const SEPOLIA = 'eip155:84532';
export const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
export const SUI_TESTNET = 'sui:testnet';
export const EVM_NETWORKS = ['eip155:1', 'eip155:56', 'eip155:8453', SEPOLIA];
export const REFUSING_WALLET = `0x${'be'.repeat(20)}`;
export const UNREADABLE_WALLET = `0x${'dd'.repeat(20)}`;

const SOLANA_RENT = 'SysvarRent111111111111111111111111111111111';

type StateOverride = Readonly<Record<string, { readonly code?: string }>>;

/** One node for each network, all without contracts. */
export interface ApiNodes {
  readonly rpcConfig: string;
  readonly solana: JsonRpcTestServer;
  close(): void;
}

export async function startApiNodes(): Promise<ApiNodes> {
  const [solana, sui, ...evm] = await Promise.all([
    startJsonRpcServer(),
    startGraphqlServer({ chainIdentifier: '4c78adac', object: null }),
    ...EVM_NETWORKS.map(async (network) => {
      const node = await startJsonRpcServer();
      node.answers = evmAnswers(network);
      return [network, node] as const;
    }),
  ]);
  solana.answers = SOLANA_ANSWERS;
  return {
    rpcConfig: rpcConfigOf({
      ...Object.fromEntries(evm.map(([network, { url }]) => [network, [providerAt(url)]])),
      [SOLANA_DEVNET]: [providerAt(solana.url)],
      [SUI_TESTNET]: [providerAt(sui.url, { transport: 'graphql' })],
    }),
    solana,
    close() {
      for (const node of [solana, sui, ...evm.map(([, server]) => server)]) node.close();
    },
  };
}

/** Every wallet takes the native coin but `REFUSING_WALLET`, and `UNREADABLE_WALLET` cannot be asked. */
export function evmAnswers(network: string): JsonRpcTestServer['answers'] {
  return {
    eth_chainId: { result: numberToHex(Number(network.split(':')[1])) },
    eth_getBalance: { result: '0x0' },
    eth_getCode: { result: '0x' },
    eth_call: (_call: object, _block: string, override: StateOverride = {}) => {
      const probe = Object.values(override)[0]?.code ?? '';
      if (probe.includes(UNREADABLE_WALLET.slice(2))) {
        return { error: { code: -32603, message: 'internal error' } };
      }
      const isTaken = probe !== '' && !probe.includes(REFUSING_WALLET.slice(2));
      return { result: isTaken ? '0x01' : '0x00' };
    },
  };
}

const SOLANA_ANSWERS: JsonRpcTestServer['answers'] = {
  getGenesisHash: { result: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' },
  getAccountInfo: (address: string) => ({
    result: { context: { slot: 1 }, value: address === SOLANA_RENT ? RENT_ACCOUNT : null },
  }),
};

const RENT_ACCOUNT = {
  lamports: 1,
  owner: 'Sysvar1111111111111111111111111111111111111',
  executable: false,
  rentEpoch: 0,
  data: [Buffer.from('0f0a000000000000000000000000f03f32', 'hex').toString('base64'), 'base64'],
};
