import { GrpcTypes } from '@mysten/sui/grpc';
import type { Network } from '@zkpay/registry';
import { afterEach, describe, expect, it } from 'vitest';
import { startGraphqlServer, type GraphqlTestServer } from '../../../test/graphql-server.js';
import {
  finishResponse,
  grpcFrame,
  startGrpcServer,
  startResponse,
  type GrpcTestServer,
} from '../../../test/grpc-server.js';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../test/json-rpc-server.js';
import { providerAt } from '../../../test/provider-at.js';
import { createProviderPool } from './create-provider-pool.js';
import type { RpcProviderPool } from './provider-pool.js';
import { RegistryProvider } from './registry.js';
import type { ProviderEntry } from './rpc-config.js';

const registry = new RegistryProvider().client;

function networkOf(caip2: string): Network {
  return registry.getNetwork(caip2) ?? expect.unreachable(caip2);
}

function poolOf(caip2: string, provider: ProviderEntry): RpcProviderPool {
  return createProviderPool({ network: networkOf(caip2), providers: [provider] });
}

describe('createProviderPool', () => {
  it('needs a driver for the chain', () => {
    const network = { ...networkOf('eip155:1'), family: 'unknown', caip2: 'unknown:1' };

    expect(() => createProviderPool({ network, providers: [] })).toThrow(
      'No chain driver for unknown:1',
    );
  });

  describe('asks a node over JSON-RPC', () => {
    let server: JsonRpcTestServer;

    afterEach(() => {
      server.close();
    });

    it.each([
      ['eip155:8453', 'eth_chainId', '0x2105', '0x1'],
      ['eip155:84532', 'eth_chainId', '0x14a34', '0x2105'],
      [
        'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        'getGenesisHash',
        '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
        'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
      ],
    ])('which chain it serves, on %s', async (caip2, method, ours, another) => {
      server = await startJsonRpcServer();
      const read = (): Promise<unknown> =>
        poolOf(caip2, providerAt(server.url)).jsonRpc('read', [], { methodClass: 'block' });

      server.answers = { [method]: { result: ours }, read: { result: 'answer' } };
      expect(await read()).toBe('answer');
      server.answers = { ...server.answers, [method]: { result: another } };
      await expect(read()).rejects.toThrow(`It does not serve ${caip2}`);
    });
  });

  describe('asks a Sui node', () => {
    /** First digits of the first checkpoint of a chain, which name it. */
    const [mainnet, testnet] = ['35834a8a', '4c78adac'];
    let graphql: GraphqlTestServer | undefined;
    let grpc: GrpcTestServer | undefined;

    afterEach(async () => {
      graphql?.close();
      await grpc?.close();
    });

    const readFrom = (provider: ProviderEntry): Promise<unknown> =>
      poolOf('sui:testnet', provider).read('read', { methodClass: 'block' }, () =>
        Promise.resolve('answer'),
      );

    it('which chain it serves, over GraphQL', async () => {
      graphql = await startGraphqlServer(() => ({ chainIdentifier: testnet }));
      const provider = providerAt(graphql.url, { transport: 'graphql' });

      expect(await readFrom(provider)).toBe('answer');
      graphql.answer = () => ({ chainIdentifier: mainnet });
      await expect(readFrom(provider)).rejects.toThrow('It does not serve sui:testnet');
    });

    it('which chain it serves, over gRPC', async () => {
      let chainId = '69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD';
      grpc = await startGrpcServer();
      grpc.handle = (stream) => {
        startResponse(stream);
        stream.write(grpcFrame(GrpcTypes.GetServiceInfoResponse.toBinary({ chainId })));
        finishResponse(stream, 0);
      };

      const provider = providerAt(grpc.url, { transport: 'grpc' });

      expect(await readFrom(provider)).toBe('answer');
      chainId = '4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S';
      await expect(readFrom(provider)).rejects.toThrow('It does not serve sui:testnet');
    });
  });

  it('takes a Yellowstone provider as it is, which cannot name its chain', async () => {
    const provider = providerAt('http://127.0.0.1:1', { transport: 'grpc' });
    const pool = poolOf('solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', provider);

    const answer = pool.read('Subscribe', { methodClass: 'head' }, () => Promise.resolve('answer'));

    expect(await answer).toBe('answer');
  });
});
