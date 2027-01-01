import { numberToHex } from 'viem';
import { startGraphqlServer } from './graphql-server.js';
import { startJsonRpcServer, type JsonRpcTestServer } from './json-rpc-server.js';
import { providerAt, rpcConfigOf } from './provider-at.js';
import { devnetAnswers, suiTestnetObjects } from './recorded-contracts.js';

export const SEPOLIA = 'eip155:84532';
export const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
export const SUI_TESTNET = 'sui:testnet';
export const EVM_NETWORKS = ['eip155:1', 'eip155:56', 'eip155:8453', SEPOLIA];
export const REFUSING_WALLET = `0x${'be'.repeat(20)}`;
export const UNREADABLE_WALLET = `0x${'dd'.repeat(20)}`;
export const TOKEN_CONTRACT = `0x${'70'.repeat(20)}`;

const SOLANA_RENT = 'SysvarRent111111111111111111111111111111111';

const TAKES_THE_COIN = '0x01';
const PROBE_ANSWERS: Readonly<Record<string, string>> = {
  [REFUSING_WALLET]: '0x00',
  [TOKEN_CONTRACT]: '0x02',
};

export interface ApiNodes {
  readonly rpcConfig: string;
  readonly solana: JsonRpcTestServer;
  close(): void;
}

export async function startApiNodes(): Promise<ApiNodes> {
  const suiObjects = suiTestnetObjects();
  const [solana, sui, ...evm] = await Promise.all([
    startJsonRpcServer(),
    startGraphqlServer(({ id }) => ({
      chainIdentifier: '4c78adac',
      object: suiObjects.get(id) ?? null,
    })),
    ...EVM_NETWORKS.map(async (network) => {
      const node = await startJsonRpcServer();
      node.answers = evmAnswers(network);
      return [network, node] as const;
    }),
  ]);
  solana.answers = devnetAnswers({ [SOLANA_RENT]: RENT_ACCOUNT });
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

export function evmAnswers(network: string): JsonRpcTestServer['answers'] {
  return {
    eth_chainId: { result: numberToHex(Number(network.split(':')[1])) },
    eth_getBalance: { result: '0x0' },
    eth_getCode: { result: '0x' },
    eth_call: ({ data }: { readonly data: string }, _block: string, override?: object) => {
      if (override === undefined) return { result: '0x00' };
      const wallet = `0x${data.slice(-40)}`;
      if (wallet === UNREADABLE_WALLET) {
        return { error: { code: -32603, message: 'internal error' } };
      }
      return { result: PROBE_ANSWERS[wallet] ?? TAKES_THE_COIN };
    },
  };
}

const RENT_ACCOUNT = {
  lamports: 1,
  owner: 'Sysvar1111111111111111111111111111111111111',
  executable: false,
  rentEpoch: 0,
  data: [Buffer.from('0f0a000000000000000000000000f03f32', 'hex').toString('base64'), 'base64'],
};
