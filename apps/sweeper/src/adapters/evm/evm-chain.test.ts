import { RpcProviderPool } from '@app/chain';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../../../../../test/eventually.js';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../../../test/json-rpc-server.js';
import { providerAt } from '../../../../../test/provider-at.js';
import { EvmChain } from './evm-chain.js';

const NETWORK = 'eip155:84532';
const WALLET = '0x0000000000000000000000000000000000000001';
const TX_HASH = '0xabc';
const NOT_KNOWN = { error: { code: -32601, message: 'the method does not exist' } };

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

  it('reads the final nonce at head minus depth when finality uses numeric confirmations', async () => {
    const snapshot = getSnapshot();
    const finality = { kind: 'depth', value: 6, reorgWindow: 15 };
    const networks = snapshot.networks.map((network) =>
      network.caip2 === NETWORK ? { ...network, finality } : network,
    );
    const registry = createRegistryClient({ ...snapshot, networks });
    const pool = new RpcProviderPool({ network: NETWORK, providers: [providerAt(node.url)] });
    node.answers = {
      eth_blockNumber: { result: '0x6a' }, // 106
      eth_getTransactionCount: { result: '0x4' },
    };

    const chain = new EvmChain(NETWORK, registry, pool);
    expect(await chain.readFinalNonce(WALLET)).toBe(4n);
    expect(node.requests.at(-1)).toMatchObject({
      method: 'eth_getTransactionCount',
      params: [WALLET, '0x64'], // 106 - 6 = 100
    });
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

  describe('several questions at once', () => {
    const questions = {
      amount: { method: 'eth_call', params: [] },
      code: { method: 'eth_getCode', params: [], mayBeEmpty: true },
    } as const;

    it.each([
      ['fails to answer', NOT_KNOWN],
      ['has nothing to say to', { result: '0x' }],
    ])('go to the next node when one %s one of them', async (_, gap) => {
      node.answers = { eth_call: gap, eth_getCode: { result: '0x60' } };
      other.answers = { eth_call: { result: '0x5' }, eth_getCode: { result: '0x' } };

      expect(await connectTo(node, other).ask('block', questions)).toEqual({
        amount: { ok: true, result: '0x5' },
        code: { ok: true, result: '0x' },
      });
    });

    it('are answered as well when a contract fails', async () => {
      const error = { code: 3, message: 'execution reverted' };
      node.answers = { eth_call: { error }, eth_getCode: { result: '0x' } };

      expect(await connectTo(node, other).ask('block', questions)).toEqual({
        amount: { ok: false, error },
        code: { ok: true, result: '0x' },
      });
      expect(other.requests).toEqual([]);
    });

    it('fail when no node answers all of them, with what the best node leaves out', async () => {
      node.answers = { eth_call: NOT_KNOWN, eth_getCode: NOT_KNOWN };
      other.answers = { eth_call: { result: '0x' }, eth_getCode: { result: '0x' } };

      await expect(connectTo(node, other).ask('block', questions)).rejects.toThrow(
        /^No node answers eth_call: 0x$/,
      );
    });
  });

  it('knows no market without a tip', async () => {
    node.answers = {
      eth_gasPrice: { result: '0x64' },
      eth_maxPriorityFeePerGas: NOT_KNOWN,
      eth_getBalance: { result: '0x3e8' },
    };

    await expect(connectTo(node).readMarket(WALLET)).rejects.toThrow(
      'No node answers eth_maxPriorityFeePerGas: RPC error -32601: the method does not exist',
    );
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

    it('believes the node that can look it up', async () => {
      node.answers = { eth_getTransactionReceipt: refusal };
      other.answers = { eth_getTransactionReceipt: { result: null } };

      expect(await connectTo(node, other).findReceipt([TX_HASH])).toBeNull();
    });

    it('fails when the nodes cannot tell', async () => {
      node.answers = { eth_getTransactionReceipt: refusal };
      other.answers = { eth_getTransactionReceipt: refusal };

      await expect(connectTo(node, other).findReceipt([TX_HASH])).rejects.toThrow(
        'No node answers eth_getTransactionReceipt: RPC error -32603: internal error',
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
