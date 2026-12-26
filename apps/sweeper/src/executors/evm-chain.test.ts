import { RpcProviderPool } from '@app/chain';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../../../../test/eventually.js';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../../test/json-rpc-server.js';
import { providerAt } from '../../../../test/provider-at.js';
import { EvmChain } from './evm-chain.js';

const NETWORK = 'eip155:84532';
const WALLET = '0x0000000000000000000000000000000000000001';
const TX_HASH = '0xabc';

describe('EvmChain', () => {
  let node: JsonRpcTestServer;
  let other: JsonRpcTestServer;

  beforeEach(async () => {
    [node, other] = await Promise.all([startJsonRpcServer(), startJsonRpcServer()]);
  });

  afterEach(() => {
    node.close();
    other.close();
  });

  it('needs a network that has a name for its final block', () => {
    const snapshot = getSnapshot();
    const finality = { kind: 'depth', value: 15, reorgWindow: 15 };
    const networks = snapshot.networks.map((network) =>
      network.caip2 === NETWORK ? { ...network, finality } : network,
    );
    const registry = createRegistryClient({ ...snapshot, networks });
    const pool = new RpcProviderPool({ network: NETWORK, providers: [providerAt(node.url)] });

    expect(() => new EvmChain(NETWORK, registry, pool)).toThrow(
      'eip155:84532 has no tag for its final block',
    );
  });

  function connectTo(...nodes: readonly JsonRpcTestServer[]): EvmChain {
    const providers = nodes.map(({ url }, index) =>
      providerAt(url, {
        name: `node ${String(index)}`,
        headers: { 'x-api-key': `key ${String(index)}` },
      }),
    );
    return new EvmChain(
      NETWORK,
      createRegistryClient(getSnapshot()),
      new RpcProviderPool({ network: NETWORK, providers }),
    );
  }

  describe('the next nonce of a wallet', () => {
    it.each([
      ['0x5', '0x7'],
      ['0x7', '0x5'],
    ])('is the one of the node that is furthest ahead (%s, %s)', async (first, second) => {
      node.answers = { eth_getTransactionCount: { result: first } };
      other.answers = { eth_getTransactionCount: { result: second } };

      expect(await connectTo(node, other).readNextNonce(WALLET)).toBe(7n);
    });
  });

  describe('looking for the receipt of a transaction', () => {
    const receipt = { transactionHash: TX_HASH, status: '0x1', logs: [] };
    const refusal = { error: { code: -32603, message: 'internal error' } };

    it('finds one that only some of the nodes have', async () => {
      node.answers = { eth_getTransactionReceipt: { result: null } };
      other.answers = { eth_getTransactionReceipt: { result: receipt } };

      expect(await connectTo(node, other).findReceipt([TX_HASH])).toEqual(receipt);
    });

    it('finds none that no node has', async () => {
      node.answers = { eth_getTransactionReceipt: { result: null } };
      other.answers = { eth_getTransactionReceipt: { result: null } };

      expect(await connectTo(node, other).findReceipt([TX_HASH])).toBeNull();
    });

    it('fails when the nodes cannot tell', async () => {
      node.answers = { eth_getTransactionReceipt: refusal };
      other.answers = { eth_getTransactionReceipt: refusal };

      await expect(connectTo(node, other).findReceipt([TX_HASH])).rejects.toThrow(
        'No node could look up a receipt: internal error',
      );
    });
  });

  describe('sending a transaction', () => {
    it.each([
      ['accepted', 'has it already', { result: { hash: TX_HASH } }],
      ['refused', 'does not have it', { result: null }],
      ['unclear', 'fails to look it up', undefined],
      ['unclear', 'refuses to look it up', { error: { code: -32601, message: 'no such method' } }],
    ])('is %s when a node refuses it and %s', async (reception, _, found) => {
      node.answers = {
        eth_sendRawTransaction: { error: { code: -32000, message: 'nonce too low' } },
        ...(found === undefined ? {} : { eth_getTransactionByHash: found }),
      };

      expect(await connectTo(node).send('0x02', TX_HASH)).toMatchObject({ reception });
    });

    it('goes to every node, with the key for each', async () => {
      node.answers = { eth_sendRawTransaction: { result: TX_HASH } };
      other.answers = { eth_sendRawTransaction: { result: TX_HASH } };

      expect(await connectTo(node, other).send('0x02', TX_HASH)).toMatchObject({
        reception: 'accepted',
      });
      await eventually(() => {
        expect([...node.requests, ...other.requests]).toMatchObject([
          { method: 'eth_sendRawTransaction', headers: { 'x-api-key': 'key 0' } },
          { method: 'eth_sendRawTransaction', headers: { 'x-api-key': 'key 1' } },
        ]);
      });
    });
  });
});
